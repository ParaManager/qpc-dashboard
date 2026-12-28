
import { useState, useEffect, useLayoutEffect, useRef, useMemo } from 'react'
import * as XLSX from 'xlsx'
import jsPDF from 'jspdf'
import autoTable from 'jspdf-autotable'
import { generateStatisticsReport } from '../lib/statisticsReport'
import { Avatar, MedalDisplay, Badge, avColor, initials, DashRow, SPORTS, SPORTS_BY_CATEGORY, SPORT_CATEGORIES, SPORT_CATEGORY_NAMES_AR, SPORT_NAMES_AR, sportLabel, effectiveStatus, buildSearchText, matchesSearch, normalizeSearch, extractQidFromFilename, TARGET_CATEGORY_OPTIONS, targetCategoryLabel, ClickablePhoto, DocPreviewButton, BackButton, getCurrentSeason, loadImageAsDataURL, safeAddImage } from '../lib/helpers'
import PhotoCropModal from '../components/PhotoCropModal'
import AthleteSportsCard from '../components/AthleteSportsCard'
import ImportCompletionSummary from '../components/ImportCompletionSummary'
import FormModal from '../components/FormModal'
import PdfCanvasPreview from '../components/PdfCanvasPreview'
import AthleteExportSelector from '../components/AthleteExportSelector'
import { ConfirmModal, toast } from '../components/Toast'
import { supabase } from '../lib/supabase'
import JSZip from 'jszip'
import { canEdit } from '../lib/useAuth'
import { isTrustedAdmin, canViewAthleteDetails } from '../lib/permissions'
import { usePersonRoles, RoleBadges } from '../components/RoleBadges.jsx'
import MultiSelectFilter from '../components/MultiSelectFilter.jsx'
import StatusScopeModal from '../components/StatusScopeModal.jsx'
import { classifyAthleteType, getAthleteDocumentRules, mergeDocuments, computeCompletion, SHARED_TYPES, normalizeType } from '../lib/documentEngine'
import { logAdminActivity } from '../lib/adminActivity'
import CareerHistory from '../components/CareerHistory.jsx'
import { useLang, translateCountry } from '../lib/LangContext.jsx'
import AthleteCardButton from '../components/AthleteCard'
import CoachStatusButton from '../components/CoachStatusButton'

const DOC_TYPES  = [
  'Photo',
  'Original Passport',
  'Mission Passport',
  'Qatar ID',
  'Medical Certificate',
  'QSS Registration',
  'Medical Report',
  'Birth Certificate',
  'QSRSN Membership',
  'Health Card',
  'MDF',
  'IPC Athlete Eligibility Agreement',
  'SDMS License',
  'ADEL Certificate',
  'Other',
]
// Required document types for completeness checks — same list the athlete
// Documents section itself tracks, minus the free-form 'Other' catch-all
// which isn't a specific required document.
const REQUIRED_DOC_TYPES = DOC_TYPES.filter(t => t !== 'Other')

// ── Single source of truth for athlete form field ↔ database column
// mapping. Previously handleSave's payload and the edit-record population
// each maintained their own incomplete, hand-written field list, and had
// drifted out of sync — sport_category, medical_status, career_profile,
// and statistics_disability were silently dropped from one or both,
// meaning they could never be saved via the modal and/or always showed
// blank when reopening an existing athlete for editing. Both directions
// now go through this one table instead of two separately-maintained lists.
//
// Every entry: [formFieldKey, dbColumnKey]. Only fields actually present in
// the athletes table's real schema are listed here — nothing invented.
const ATHLETE_FIELD_MAP = [
  ['name', 'name'],
  ['nameAr', 'name_ar'],
  ['dob', 'dob'],
  ['gender', 'gender'],
  ['nationality', 'nationality'],
  ['sportCategory', 'sport_category'],
  ['sport', 'sport'],
  ['classification', 'classification'],
  ['disability', 'disability'],
  ['statistics_disability', 'statistics_disability'],
  ['coachId', 'coach_id'],
  ['status', 'status'],
  ['statusStart', 'status_start'],
  ['statusEnd', 'status_end'],
  ['phone', 'phone'],
  ['email', 'email'],
  ['joinDate', 'join_date'],
  ['medicalStatus', 'medical_status'],
  ['careerProfile', 'career_profile'],
  ['club', 'club'],
  ['designation', 'designation'],
  ['residencyStatus', 'residency_status'],
  ['targetCategory', 'target_category'],
  ['qssNumber', 'qss_number'],
  ['passportNumber', 'passport_number'],
  ['passportExpiry', 'passport_expiry'],
  ['idNumber', 'id_number'],
  ['idExpiry', 'id_expiry'],
]

// athlete DB record → form field object, for populating the edit modal.
// Derived directly from ATHLETE_FIELD_MAP above so the two directions can
// never drift out of sync with each other again.
function athleteToFormFields(a) {
  const out = { id: a.id }
  for (const [formKey, dbKey] of ATHLETE_FIELD_MAP) {
    out[formKey] = (formKey === 'statusStart' || formKey === 'statusEnd') ? (a[dbKey] || '') : a[dbKey]
  }
  return out
}
// Mirrors the detail view's completion-card logic exactly (classifyAthleteType
// + getAthleteDocumentRules), so the table's Missing Documents column always
// agrees with the completion card and missing-document badges — no separate
// hardcoded rule set. `athlete` is required so the engine can classify by
// nationality/sport_category the same way everywhere.
function athleteDocStatus(athleteId, documents, athlete) {
  const myDocs = (documents || []).filter(d => d.athlete_id === athleteId)
  const athleteType = classifyAthleteType(athlete)
  const hasMissionPassportDoc = myDocs.some(d => d.type === 'Mission Passport')
  const required = getAthleteDocumentRules(athleteType, hasMissionPassportDoc).required
  if (myDocs.length === 0) return { key: 'none', missing: required.length, missingTypes: required }
  const present = new Set(myDocs.map(d => d.type))
  const missingTypes = required.filter(t => !present.has(t))
  if (missingTypes.length === 0) return { key: 'complete', missing: 0, missingTypes: [] }
  return { key: 'missing', missing: missingTypes.length, missingTypes }
}

// ── Import Documents (admin only) ──────────────────────────────────
// Filenames are used ONLY to extract the QID (the part before the first
// underscore) to match an athlete via athletes.id_number. The document type
// is always whatever the admin explicitly selected — never inferred from
// the filename. extractQidFromFilename now lives in helpers.jsx so the
// Employee bulk importer can reuse the exact same logic.

function BulkImportDocsModal({ athletes, documents, lang, profile, onClose, onDone }) {
  const ar = lang === 'ar'
  const L = (en, arText) => ar ? arText : en

  const [docType, setDocType] = useState(DOC_TYPES[0])
  const [files, setFiles] = useState([])
  const [dragOver, setDragOver] = useState(false)
  const [importing, setImporting] = useState(false)
  const [progress, setProgress] = useState({ done: 0, total: 0 })
  const [summary, setSummary] = useState(null)
  const fileInputRef = useRef(null)
  // Per-duplicate chosen action, keyed by a stable index into the
  // duplicates list (rebuilt each render from `preview`, see below).
  const [dupeActions, setDupeActions] = useState({})

  function addFiles(fileList) {
    const arr = Array.from(fileList || [])
    if (arr.length) setFiles(prev => [...prev, ...arr])
  }

  // Build the preview classification: matched / unmatched / ambiguous /
  // duplicate, based on the currently selected document type. Files
  // identical in name+size to an earlier file already placed in this same
  // batch (matched or duplicate) are treated as extra copies: only the
  // first usable occurrence is kept, the rest are pushed to duplicates so
  // they're never silently imported twice from one batch.
  const preview = (() => {
    const matched = [], unmatched = [], ambiguous = [], duplicates = []
    const seenInBatch = new Set() // key: athleteId|name|size
    for (const file of files) {
      const qid = extractQidFromFilename(file.name)
      if (!qid) { unmatched.push({ file, qid }); continue }
      const matches = athletes.filter(a => a.id_number && a.id_number.trim() === qid)
      if (matches.length === 0) { unmatched.push({ file, qid }); continue }
      if (matches.length > 1) { ambiguous.push({ file, qid, matches }); continue }
      const athlete = matches[0]
      const batchKey = `${athlete.id}|${file.name}|${file.size}`
      const existingDoc = documents.find(d =>
        d.athlete_id === athlete.id &&
        d.type === docType &&
        d.name === file.name &&
        d.file_size === file.size
      )
      if (existingDoc) { duplicates.push({ file, qid, athlete, existingDoc }); continue }
      if (seenInBatch.has(batchKey)) { duplicates.push({ file, qid, athlete, existingDoc: null }); continue }
      seenInBatch.add(batchKey)
      matched.push({ file, qid, athlete })
    }
    return { matched, unmatched, ambiguous, duplicates }
  })()

  function dupeAction(i) { return dupeActions[i] || 'skip' }
  function setAllDupeActions(action) {
    const next = {}
    preview.duplicates.forEach((_, i) => { next[i] = action })
    setDupeActions(next)
  }

  async function handleImport() {
    const toReplace = preview.duplicates
      .map((d, i) => ({ d, i }))
      .filter(({ d, i }) => dupeAction(i) === 'replace' && d.existingDoc)
    if (preview.matched.length === 0 && toReplace.length === 0) return
    // One stable ID for this entire import run, generated once up front and
    // reused for the single final notification below — Date.now() alone was
    // not a real dedup key since it's always different on every call; this
    // ID is what actually identifies "this one import operation".
    const operationId = crypto.randomUUID ? crypto.randomUUID() : `${Date.now()}-${Math.random().toString(36).slice(2,10)}`
    setImporting(true)
    setProgress({ done: 0, total: preview.matched.length + toReplace.length })
    let imported = 0, replaced = 0, failed = 0

    for (const item of preview.matched) {
      try {
        const ext = item.file.name.split('.').pop()
        const path = `${item.athlete.id}/${Date.now()}_${Math.random().toString(36).slice(2,8)}.${ext}`
        const { error: upErr } = await supabase.storage.from('athlete-documents').upload(path, item.file)
        if (upErr) throw upErr
        const { data } = supabase.storage.from('athlete-documents').getPublicUrl(path)
        const { error: dbErr } = await supabase.from('athlete_documents').insert({
          athlete_id: item.athlete.id, name: item.file.name, type: docType,
          file_url: data.publicUrl, file_path: path, file_size: item.file.size,
        })
        if (dbErr) throw dbErr
        imported++
      } catch {
        failed++
      }
      setProgress(p => ({ ...p, done: p.done + 1 }))
    }

    // Replacements: upload new file first, then update the existing record,
    // and only delete the old storage file once both steps above succeeded.
    // Never delete the old file first, and clean up the newly uploaded file
    // if the database update fails, so nothing is ever orphaned and the old
    // document stays fully intact on any failure.
    for (const { d } of toReplace) {
      let newPath = null
      try {
        const ext = d.file.name.split('.').pop()
        newPath = `${d.athlete.id}/${Date.now()}_${Math.random().toString(36).slice(2,8)}.${ext}`
        const { error: upErr } = await supabase.storage.from('athlete-documents').upload(newPath, d.file)
        if (upErr) throw upErr
        const { data } = supabase.storage.from('athlete-documents').getPublicUrl(newPath)
        const { error: updErr } = await supabase.from('athlete_documents').update({
          name: d.file.name, file_url: data.publicUrl, file_path: newPath,
          file_size: d.file.size, uploaded_at: new Date().toISOString(),
        }).eq('id', d.existingDoc.id)
        if (updErr) {
          await supabase.storage.from('athlete-documents').remove([newPath])
          throw updErr
        }
        // DB update succeeded — now safe to remove the old file.
        if (d.existingDoc.file_path) {
          await supabase.storage.from('athlete-documents').remove([d.existingDoc.file_path])
        }
        replaced++
      } catch {
        failed++
      }
      setProgress(p => ({ ...p, done: p.done + 1 }))
    }

    setImporting(false)
    const skippedDuplicates = preview.duplicates.filter((_, i) => dupeAction(i) !== 'replace').length
    setSummary({
      imported, replaced, failed,
      skippedDuplicates,
      unmatched: preview.unmatched.length,
      ambiguous: preview.ambiguous.length,
    })
    // Exactly one notification per import operation, keyed on the stable
    // operationId generated at the start of this function — a retried or
    // duplicated call for the same run (which cannot happen from the UI
    // today, since the button is disabled while importing, but this is the
    // actual guarantee rather than relying on that alone) can never insert
    // a second notification for the same operation.
    const { data: admins } = await supabase.from('profiles').select('id').eq('role', 'admin')
    if (admins?.length) {
      const nothingHappened = imported === 0 && replaced === 0 && failed === 0
      const succeeded = (imported + replaced) > 0 && failed === 0
      const partial = (imported + replaced) > 0 && failed > 0
      // All files were skipped as duplicates (or there was simply nothing
      // matched to act on) — this is a completed, successful run, not a
      // failure, even though zero files were actually written.
      const type = nothingHappened ? 'import_succeeded' : (succeeded || partial ? 'import_succeeded' : 'import_failed')
      const summaryText = nothingHappened
        ? (ar ? 'لم يتم استيراد أي وثائق جديدة لأن جميع الملفات المحددة تم تخطيها.' : 'No new documents were imported because all selected files were skipped.')
        : (ar
            ? `تم استيراد ${imported}، استبدال ${replaced}، تخطي ${skippedDuplicates}، غير مطابق ${preview.unmatched.length}، فشل ${failed}`
            : `Imported ${imported}, replaced ${replaced}, skipped ${skippedDuplicates}, unmatched ${preview.unmatched.length}, failed ${failed}`)
      const { error: notifErr } = await supabase.from('notifications').insert(admins.map(a => ({
        user_id: a.id,
        type,
        title: nothingHappened
          ? (ar ? 'اكتمل الاستيراد — لا جديد' : 'Import completed — nothing new')
          : succeeded
            ? (ar ? 'اكتمل استيراد الوثائق' : 'Document import completed')
            : partial
              ? (ar ? 'اكتمل استيراد الوثائق جزئياً' : 'Document import completed with errors')
              : (ar ? 'فشل استيراد الوثائق' : 'Document import failed'),
        body: summaryText,
        data: { page: 'athletes' },
        read: false,
        category: 'Documents', target_path: 'athletes', related_entity_type: 'import_batch', related_entity_id: operationId,
        dedup_key: `doc-import-${type === 'import_failed' ? 'failed' : 'succeeded'}-${operationId}-${a.id}`,
      })))
      if (notifErr) console.error('[notifications] failed to insert import result notification:', notifErr)
    }
    // Permanent audit trail row for this import operation — kept separate
    // from the richer, existing all-admins broadcast notification above
    // (which already reaches both trusted admins, since both have
    // role='admin') rather than sending a second, duplicate notification.
    await supabase.from('activity_log').insert({
      actor_id: profile?.id || null,
      actor_name: profile?.full_name || profile?.email || 'Someone',
      actor_email: (profile?.email || '').toLowerCase() || null,
      action: failed > 0 && (imported + replaced) === 0 ? 'import_failed' : 'import_succeeded',
      entity_type: 'import',
      entity_id: operationId,
      entity_label: `${imported} imported, ${replaced} replaced, ${failed} failed`,
      module: 'athletes',
      metadata: { imported, replaced, failed, skipped: skippedDuplicates, unmatched: preview.unmatched.length },
    })
    // Deliberately NOT calling onDone() here — refreshing (and, for the
    // parent's onDone wiring, closing) must wait until the user explicitly
    // dismisses this completion screen via Close/X, so the summary stays
    // visible and unchanged until then.
  }

  async function handleClose() {
    if (summary) await onDone()
    onClose()
  }

  return (
    <div className="modal-overlay" onClick={() => !importing && !summary && onClose()}>
      <div className="modal-box" style={{ width: 720 }} onClick={e => e.stopPropagation()}>
        <div className="modal-header">
          <div className="modal-title">{L('Upload Documents', 'رفع مستندات')}</div>
          <button className="modal-close" onClick={() => !importing && handleClose()}><i className="ti ti-x" /></button>
        </div>

        <div className="modal-body">
          {summary ? (
            <ImportCompletionSummary summary={summary} L={L} />
          ) : (
            <>
              <div className="form-group">
                <label className="form-label">{L('Document Type', 'نوع الوثيقة')}</label>
                <select className="form-input" value={docType} onChange={e => setDocType(e.target.value)} disabled={importing}>
                  {DOC_TYPES.map(t => <option key={t} value={t}>{ar ? (DOC_TYPES_AR[t] || t) : t}</option>)}
                </select>
                <div style={{ fontSize: 12, color: 'var(--text3)', marginTop: 6 }}>
                  {L('All imported files will be saved as this document type, regardless of filename.', 'سيتم حفظ جميع الملفات المستوردة بهذا النوع من الوثائق، بغض النظر عن اسم الملف.')}
                </div>
              </div>

              <div
                onDragOver={e => { e.preventDefault(); setDragOver(true) }}
                onDragLeave={() => setDragOver(false)}
                onDrop={e => { e.preventDefault(); setDragOver(false); addFiles(e.dataTransfer.files) }}
                onClick={() => fileInputRef.current?.click()}
                style={{
                  border: `2px dashed ${dragOver ? '#0085C7' : 'var(--border)'}`,
                  borderRadius: 12, padding: '24px 16px', textAlign: 'center', cursor: 'pointer',
                  background: dragOver ? 'rgba(0,133,199,.05)' : 'var(--surface2)', marginBottom: 16, marginTop: 12,
                }}>
                <i className="ti ti-upload" style={{ fontSize: 26, color: 'var(--text3)' }} />
                <div style={{ fontSize: 13, marginTop: 8 }}>{L('Click or drag files here', 'انقر أو اسحب الملفات هنا')}</div>
                <div style={{ fontSize: 11, color: 'var(--text3)', marginTop: 4 }}>{L('Filenames must start with the athlete QID, e.g. 123456789_id.pdf', 'يجب أن يبدأ اسم الملف بالرقم الشخصي للرياضي، مثال: 123456789_id.pdf')}</div>
                <input ref={fileInputRef} type="file" multiple style={{ display: 'none' }} onChange={e => { addFiles(e.target.files); e.target.value = '' }} />
              </div>

              {files.length > 0 && (
                <div style={{ fontSize: 12, color: 'var(--text2)', marginBottom: 12 }}>
                  {files.length} {L('file(s) selected', 'ملف تم اختياره')} — {preview.matched.length} {L('matched', 'مطابق')}, {preview.unmatched.length} {L('unmatched', 'غير مطابق')}, {preview.ambiguous.length} {L('ambiguous', 'غير مؤكد')}, {preview.duplicates.length} {L('duplicates', 'مكرر')}
                </div>
              )}

              {importing && (
                <div style={{ marginBottom: 16 }}>
                  <div style={{ height: 8, background: 'var(--surface2)', borderRadius: 6, overflow: 'hidden' }}>
                    <div style={{ height: '100%', width: `${progress.total ? (progress.done / progress.total) * 100 : 0}%`, background: '#0085C7', transition: 'width .2s' }} />
                  </div>
                  <div style={{ fontSize: 12, color: 'var(--text3)', marginTop: 6 }}>{progress.done} / {progress.total} {L('uploaded', 'تم الرفع')}</div>
                </div>
              )}

              {files.length > 0 && (
                <div style={{ maxHeight: 320, overflowY: 'auto', display: 'flex', flexDirection: 'column', gap: 14 }}>
                  {preview.matched.length > 0 && (
                    <div>
                      <div style={{ fontSize: 11, fontWeight: 700, color: '#00875a', textTransform: 'uppercase', letterSpacing: '.04em', marginBottom: 6 }}>{L('Matched', 'مطابق')} ({preview.matched.length})</div>
                      {preview.matched.map((m, i) => (
                        <div key={i} style={{ display: 'flex', justifyContent: 'space-between', gap: 8, padding: '8px 10px', background: 'var(--surface2)', borderRadius: 8, marginBottom: 4, fontSize: 12 }}>
                          <span style={{ overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap', flex: 1 }}>{m.file.name}</span>
                          <span style={{ color: 'var(--text2)' }}>{ar && m.athlete.name_ar ? m.athlete.name_ar : m.athlete.name}</span>
                          <span style={{ color: 'var(--text3)', fontFamily: 'monospace' }}>{m.qid}</span>
                          <span className="badge badge-green" style={{ fontSize: 10 }}>{ar ? (DOC_TYPES_AR[docType] || docType) : docType}</span>
                        </div>
                      ))}
                    </div>
                  )}
                  {preview.unmatched.length > 0 && (
                    <div>
                      <div style={{ fontSize: 11, fontWeight: 700, color: '#d97706', textTransform: 'uppercase', letterSpacing: '.04em', marginBottom: 6 }}>{L('Unmatched', 'غير مطابق')} ({preview.unmatched.length})</div>
                      {preview.unmatched.map((m, i) => (
                        <div key={i} style={{ display: 'flex', justifyContent: 'space-between', gap: 8, padding: '8px 10px', background: 'var(--surface2)', borderRadius: 8, marginBottom: 4, fontSize: 12 }}>
                          <span style={{ overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap', flex: 1 }}>{m.file.name}</span>
                          <span style={{ color: 'var(--text3)', fontFamily: 'monospace' }}>{m.qid || '—'}</span>
                        </div>
                      ))}
                    </div>
                  )}
                  {preview.ambiguous.length > 0 && (
                    <div>
                      <div style={{ fontSize: 11, fontWeight: 700, color: '#d97706', textTransform: 'uppercase', letterSpacing: '.04em', marginBottom: 6 }}>{L('Ambiguous matches', 'تطابقات غير مؤكدة')} ({preview.ambiguous.length})</div>
                      {preview.ambiguous.map((m, i) => (
                        <div key={i} style={{ padding: '8px 10px', background: 'var(--surface2)', borderRadius: 8, marginBottom: 4, fontSize: 12 }}>
                          <div style={{ display: 'flex', justifyContent: 'space-between' }}>
                            <span style={{ overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap', flex: 1 }}>{m.file.name}</span>
                            <span style={{ color: 'var(--text3)', fontFamily: 'monospace' }}>{m.qid}</span>
                          </div>
                          <div style={{ color: 'var(--text3)', marginTop: 2 }}>{m.matches.length} {L('athletes share this QID', 'رياضيون يشتركون في هذا الرقم')}</div>
                        </div>
                      ))}
                    </div>
                  )}
                  {preview.duplicates.length > 0 && (
                    <div>
                      <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', flexWrap: 'wrap', gap: 8, marginBottom: 8 }}>
                        <div style={{ fontSize: 11, fontWeight: 700, color: 'var(--text3)', textTransform: 'uppercase', letterSpacing: '.04em' }}>{L('Duplicates', 'مكرر')} ({preview.duplicates.length})</div>
                        <div style={{ display: 'flex', gap: 6 }}>
                          <button type="button" onClick={() => setAllDupeActions('skip')} disabled={importing}
                            style={{ fontSize: 11, padding: '4px 10px', borderRadius: 20, border: '1px solid var(--border)', background: 'var(--surface)', color: 'var(--text2)', cursor: 'pointer' }}>
                            {L('Skip All Duplicates', 'تخطي كل المكررات')}
                          </button>
                          <button type="button" onClick={() => setAllDupeActions('replace')} disabled={importing}
                            style={{ fontSize: 11, padding: '4px 10px', borderRadius: 20, border: '1px solid #0085C7', background: 'rgba(0,133,199,.08)', color: '#0085C7', cursor: 'pointer' }}>
                            {L('Replace All Duplicates', 'استبدال كل المكررات')}
                          </button>
                        </div>
                      </div>
                      {preview.duplicates.map((m, i) => {
                        const action = dupeAction(i)
                        const canReplace = !!m.existingDoc
                        return (
                          <div key={i} style={{ padding: '10px 10px', background: 'var(--surface2)', borderRadius: 8, marginBottom: 6, fontSize: 12 }}>
                            <div style={{ display: 'flex', justifyContent: 'space-between', gap: 8, marginBottom: 4 }}>
                              <span style={{ overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap', flex: 1, fontWeight: 500 }}>{m.file.name}</span>
                              <span style={{ color: 'var(--text2)' }}>{ar && m.athlete?.name_ar ? m.athlete.name_ar : m.athlete?.name}</span>
                              <span style={{ color: 'var(--text3)', fontFamily: 'monospace' }}>{m.qid}</span>
                              <span className="badge badge-blue" style={{ fontSize: 10 }}>{ar ? (DOC_TYPES_AR[docType] || docType) : docType}</span>
                            </div>
                            {m.existingDoc && (
                              <div style={{ color: 'var(--text3)', marginBottom: 6 }}>
                                {L('Existing', 'الحالي')}: {m.existingDoc.name} — {m.existingDoc.uploaded_at ? new Date(m.existingDoc.uploaded_at).toLocaleDateString() : '—'}
                              </div>
                            )}
                            {!canReplace && (
                              <div style={{ color: 'var(--text3)', marginBottom: 6 }}>
                                {L('Duplicate within this batch — only the first occurrence can be imported.', 'مكرر ضمن هذه الدفعة — يمكن استيراد النسخة الأولى فقط.')}
                              </div>
                            )}
                            <div style={{ display: 'flex', gap: 6 }}>
                              <button type="button" disabled={importing} onClick={() => setDupeActions(prev => ({ ...prev, [i]: 'skip' }))}
                                style={{ fontSize: 11, padding: '4px 10px', borderRadius: 20, cursor: 'pointer',
                                  border: `1px solid ${action === 'skip' ? 'var(--text3)' : 'var(--border)'}`,
                                  background: action === 'skip' ? 'var(--surface)' : 'transparent',
                                  color: action === 'skip' ? 'var(--text)' : 'var(--text3)', fontWeight: action === 'skip' ? 600 : 400 }}>
                                {L('Skip', 'تخطي')}
                              </button>
                              <button type="button" disabled={importing || !canReplace} onClick={() => canReplace && setDupeActions(prev => ({ ...prev, [i]: 'replace' }))}
                                style={{ fontSize: 11, padding: '4px 10px', borderRadius: 20, cursor: canReplace ? 'pointer' : 'not-allowed',
                                  border: `1px solid ${action === 'replace' ? '#0085C7' : 'var(--border)'}`,
                                  background: action === 'replace' ? 'rgba(0,133,199,.1)' : 'transparent',
                                  color: action === 'replace' ? '#0085C7' : 'var(--text3)', fontWeight: action === 'replace' ? 600 : 400,
                                  opacity: canReplace ? 1 : .5 }}>
                                {L('Replace', 'استبدال')}
                              </button>
                            </div>
                          </div>
                        )
                      })}
                    </div>
                  )}
                </div>
              )}
            </>
          )}
        </div>

        <div className="modal-footer">
          {summary ? (
            <button className="btn btn-blue" onClick={handleClose}>{L('Close', 'إغلاق')}</button>
          ) : (
            <>
              <button className="btn-cancel" onClick={onClose} disabled={importing}>{L('Cancel', 'إلغاء')}</button>
              {(() => {
                const replaceCount = preview.duplicates.filter((_, i) => dupeAction(i) === 'replace' && preview.duplicates[i].existingDoc).length
                const totalActionable = preview.matched.length + replaceCount
                return (
                  <button className="btn btn-blue" disabled={importing || totalActionable === 0} onClick={handleImport}>
                    {importing ? L('Uploading…', 'جارٍ الرفع...') : `${L('Upload', 'رفع')} (${totalActionable})`}
                  </button>
                )
              })()}
            </>
          )}
        </div>
      </div>
    </div>
  )
}
const DOC_TYPES_AR = {
  'Photo':'صورة', 'Original Passport':'الجواز الأصلي', 'Mission Passport':'جواز المهمة',
  'Qatar ID':'الرقم الشخصي',
  'Medical Certificate':'شهادة طبية', 'QSS Registration':'تسجيل QSS',
  'Medical Report':'تقرير طبي',
  'Birth Certificate':'شهادة ميلاد', 'QSRSN Membership':'عضوية QSRSN',
  'Health Card':'بطاقة صحية', 'MDF':'MDF',
  'IPC Athlete Eligibility Agreement':'اتفاقية أهلية IPC',
  'SDMS License':'رخصة SDMS', 'ADEL Certificate':'شهادة ADEL', 'Other':'أخرى',
}

// ── Export Documents (admin only) ──────────────────────────────────
function sanitizeFilename(name) {
  return name.replace(/[\\/:*?"<>|]/g, '_').replace(/\s+/g, ' ').trim() || 'file'
}

function BulkExportDocsModal({ athletes, documents, lang, onClose }) {
  const ar = lang === 'ar'
  const L = (en, arText) => ar ? arText : en

  const [docType, setDocType] = useState(DOC_TYPES[0])
  const [multiMode, setMultiMode] = useState('latest') // 'latest' | 'all'
  const [exporting, setExporting] = useState(false)
  const [progress, setProgress] = useState({ done: 0, total: 0 })
  const [done, setDone] = useState(false)

  const rows = athletes.map(a => {
    const docs = documents
      .filter(d => d.athlete_id === a.id && d.type === docType)
      .sort((x, y) => new Date(y.uploaded_at || 0) - new Date(x.uploaded_at || 0))
    return { athlete: a, docs }
  })
  const withDoc = rows.filter(r => r.docs.length > 0)
  const missing = rows.filter(r => r.docs.length === 0)
  const withMultiple = rows.filter(r => r.docs.length > 1)

  const filesToInclude = multiMode === 'latest'
    ? withDoc.map(r => ({ athlete: r.athlete, docs: [r.docs[0]] }))
    : withDoc.map(r => ({ athlete: r.athlete, docs: r.docs }))
  const totalFiles = filesToInclude.reduce((sum, r) => sum + r.docs.length, 0)

  async function handleExport() {
    if (totalFiles === 0) return
    setExporting(true)
    setProgress({ done: 0, total: totalFiles })
    const zip = new JSZip()
    const usedNames = new Set()

    for (const { athlete, docs } of filesToInclude) {
      const baseName = sanitizeFilename(`${athlete.name}_${docType}`)
      for (let i = 0; i < docs.length; i++) {
        const doc = docs[i]
        try {
          const res = await fetch(doc.file_url)
          const blob = await res.blob()
          const ext = (doc.name && doc.name.includes('.')) ? doc.name.split('.').pop() : (doc.file_path?.split('.').pop() || 'bin')
          let filename = `${baseName}.${ext}`
          let n = 2
          while (usedNames.has(filename)) { filename = `${baseName}_${n}.${ext}`; n++ }
          usedNames.add(filename)
          zip.file(filename, blob)
        } catch {
          // skip this file on fetch failure; does not fail the whole export
        }
        setProgress(p => ({ ...p, done: p.done + 1 }))
      }
    }

    if (missing.length > 0) {
      const header = 'Athlete Name,Athlete QID,Missing Document Type\n'
      const lines = missing.map(r => `"${(r.athlete.name || '').replace(/"/g, '""')}","${r.athlete.id_number || ''}","${docType}"`).join('\n')
      zip.file('missing_documents_report.csv', header + lines)
    }

    const blob = await zip.generateAsync({ type: 'blob' })
    const url = URL.createObjectURL(blob)
    const link = document.createElement('a')
    link.href = url
    link.download = `${sanitizeFilename(docType)}_export.zip`
    document.body.appendChild(link)
    link.click()
    document.body.removeChild(link)
    URL.revokeObjectURL(url)

    setExporting(false)
    setDone(true)
  }

  return (
    <div className="modal-overlay" onClick={() => !exporting && onClose()}>
      <div className="modal-box" style={{ width: 680 }} onClick={e => e.stopPropagation()}>
        <div className="modal-header">
          <div className="modal-title">{L('Export Documents', 'تصدير وثائق')}</div>
          <button className="modal-close" onClick={() => !exporting && onClose()}><i className="ti ti-x" /></button>
        </div>

        <div className="modal-body">
          {done ? (
            <div style={{ textAlign: 'center', padding: '20px 0' }}>
              <i className="ti ti-circle-check" style={{ fontSize: 40, color: '#00875a' }} />
              <div style={{ fontWeight: 600, fontSize: 14, marginTop: 10 }}>{L('Export complete', 'اكتمل التصدير')}</div>
              <div style={{ fontSize: 12, color: 'var(--text3)', marginTop: 4 }}>
                {totalFiles} {L('file(s) downloaded', 'ملف تم تنزيله')}{missing.length > 0 ? ` · ${missing.length} ${L('missing (see report in ZIP)', 'مفقود (راجع التقرير داخل الملف المضغوط)')}` : ''}
              </div>
            </div>
          ) : (
            <>
              <div style={{ fontSize: 12, color: 'var(--text2)', marginBottom: 14 }}>
                {athletes.length} {L('athlete(s) selected', 'رياضي تم اختياره')}
              </div>

              <div className="form-group">
                <label className="form-label">{L('Document Type', 'نوع الوثيقة')}</label>
                <select className="form-input" value={docType} onChange={e => setDocType(e.target.value)} disabled={exporting}>
                  {DOC_TYPES.map(t => <option key={t} value={t}>{ar ? (DOC_TYPES_AR[t] || t) : t}</option>)}
                </select>
              </div>

              <div style={{ display: 'grid', gridTemplateColumns: 'repeat(3, 1fr)', gap: 8, margin: '14px 0' }}>
                <div className="badge badge-green" style={{ padding: '8px 10px', fontSize: 12, justifyContent: 'flex-start' }}>{L('Has document', 'يمتلك الوثيقة')}: {withDoc.length}</div>
                <div className="badge badge-amber" style={{ padding: '8px 10px', fontSize: 12, justifyContent: 'flex-start' }}>{L('Missing', 'مفقود')}: {missing.length}</div>
                <div className="badge badge-blue" style={{ padding: '8px 10px', fontSize: 12, justifyContent: 'flex-start' }}>{L('Multiple files', 'ملفات متعددة')}: {withMultiple.length}</div>
              </div>

              {withMultiple.length > 0 && (
                <div className="form-group">
                  <label className="form-label">{L('For athletes with multiple files of this type', 'للرياضيين الذين لديهم عدة ملفات من هذا النوع')}</label>
                  <div style={{ display: 'flex', gap: 8 }}>
                    <button type="button" disabled={exporting} onClick={() => setMultiMode('latest')}
                      style={{ fontSize: 12, padding: '6px 12px', borderRadius: 20, cursor: 'pointer',
                        border: `1px solid ${multiMode === 'latest' ? '#0085C7' : 'var(--border)'}`,
                        background: multiMode === 'latest' ? 'rgba(0,133,199,.1)' : 'transparent',
                        color: multiMode === 'latest' ? '#0085C7' : 'var(--text2)', fontWeight: multiMode === 'latest' ? 600 : 400 }}>
                      {L('Download latest only', 'تنزيل الأحدث فقط')}
                    </button>
                    <button type="button" disabled={exporting} onClick={() => setMultiMode('all')}
                      style={{ fontSize: 12, padding: '6px 12px', borderRadius: 20, cursor: 'pointer',
                        border: `1px solid ${multiMode === 'all' ? '#0085C7' : 'var(--border)'}`,
                        background: multiMode === 'all' ? 'rgba(0,133,199,.1)' : 'transparent',
                        color: multiMode === 'all' ? '#0085C7' : 'var(--text2)', fontWeight: multiMode === 'all' ? 600 : 400 }}>
                      {L('Download all', 'تنزيل الكل')}
                    </button>
                  </div>
                </div>
              )}

              {missing.length > 0 && (
                <div style={{ marginTop: 14 }}>
                  <div style={{ fontSize: 11, fontWeight: 700, color: '#d97706', textTransform: 'uppercase', letterSpacing: '.04em', marginBottom: 6 }}>
                    {L('Missing this document', 'مفقود هذه الوثيقة')} ({missing.length})
                  </div>
                  <div style={{ maxHeight: 140, overflowY: 'auto', display: 'flex', flexDirection: 'column', gap: 4 }}>
                    {missing.map(r => (
                      <div key={r.athlete.id} style={{ display: 'flex', justifyContent: 'space-between', gap: 8, padding: '6px 10px', background: 'var(--surface2)', borderRadius: 8, fontSize: 12 }}>
                        <span>{ar && r.athlete.name_ar ? r.athlete.name_ar : r.athlete.name}</span>
                        <span style={{ color: 'var(--text3)', fontFamily: 'monospace' }}>{r.athlete.id_number || '—'}</span>
                      </div>
                    ))}
                  </div>
                  <div style={{ fontSize: 11, color: 'var(--text3)', marginTop: 6 }}>
                    {L('A report listing these will be included in the ZIP.', 'سيتم تضمين تقرير بهذه الحالات داخل الملف المضغوط.')}
                  </div>
                </div>
              )}

              {exporting && (
                <div style={{ marginTop: 16 }}>
                  <div style={{ height: 8, background: 'var(--surface2)', borderRadius: 6, overflow: 'hidden' }}>
                    <div style={{ height: '100%', width: `${progress.total ? (progress.done / progress.total) * 100 : 0}%`, background: '#0085C7', transition: 'width .2s' }} />
                  </div>
                  <div style={{ fontSize: 12, color: 'var(--text3)', marginTop: 6 }}>{progress.done} / {progress.total} {L('processed', 'تمت معالجته')}</div>
                </div>
              )}
            </>
          )}
        </div>

        <div className="modal-footer">
          {done ? (
            <button className="btn btn-blue" onClick={onClose}>{L('Close', 'إغلاق')}</button>
          ) : (
            <>
              <button className="btn-cancel" onClick={onClose} disabled={exporting}>{L('Cancel', 'إلغاء')}</button>
              <button className="btn btn-blue" disabled={exporting || totalFiles === 0} onClick={handleExport}>
                {exporting ? L('Exporting…', 'جارٍ التصدير...') : `${L('Download ZIP', 'تنزيل الملف المضغوط')} (${totalFiles})`}
              </button>
            </>
          )}
        </div>
      </div>
    </div>
  )
}

const DOC_ICONS  = {
  'Photo':                          'ti-photo',
  'Original Passport':              'ti-id',
  'Mission Passport':               'ti-id',
  'Qatar ID':                       'ti-id-badge',
  'Medical Certificate':            'ti-heart-rate-monitor',
  'QSS Registration':               'ti-clipboard-list',
  'Medical Report':                 'ti-stethoscope',
  'Birth Certificate':              'ti-certificate',
  'QSRSN Membership':               'ti-users',
  'Health Card':                    'ti-heart',
  'MDF':                            'ti-file-description',
  'IPC Athlete Eligibility Agreement': 'ti-file-check',
  'SDMS License':                   'ti-license',
  'ADEL Certificate':                'ti-award',
  'Other':                          'ti-file',
}
const DOC_COLORS = {
  'Photo':                          '#0085C7',
  'Original Passport':              '#0085C7',
  'Mission Passport':               '#e67e22',
  'Qatar ID':                       '#009F6B',
  'Medical Certificate':            '#EE334E',
  'QSS Registration':               '#8b5cf6',
  'Medical Report':                 '#EE334E',
  'Birth Certificate':              '#e67e22',
  'QSRSN Membership':               '#8b5cf6',
  'Health Card':                    '#EE334E',
  'MDF':                            '#16a085',
  'IPC Athlete Eligibility Agreement': '#0085C7',
  'SDMS License':                   '#e67e22',
  'ADEL Certificate':                '#009F6B',
  'Other':                          '#9aa3b2',
}

function formatFileSize(bytes) {
  if (!bytes) return ''
  if (bytes < 1024) return `${bytes} B`
  if (bytes < 1024 * 1024) return `${(bytes/1024).toFixed(1)} KB`
  return `${(bytes/(1024*1024)).toFixed(1)} MB`
}

// ── PDF export (filtered/sorted athlete list, with photos + QPC letterhead) ──
async function buildAthletesListPdfDoc(athletes, coaches, documents, visibleCols, allCols, lang, athleteSportsByAthlete = {}, filterSummaryText = '') {
  const ar = lang === 'ar'
  const STATUS_AR = {'Active':'نشط','Inactive':'غير نشط','On Leave':'في إجازة','In Competition':'في منافسة','In Training Camp':'في معسكر تدريبي','Injured':'مصاب','Under Medical Review':'تحت المراجعة الطبية','Suspended':'موقوف','Retired':'متقاعد'}
  // Established app-wide Arabic maps (same values used elsewhere in this
  // file — exportExcel, the live table) for the other localized fields
  // that have a real Arabic mapping. Fields with no existing Arabic
  // mapping anywhere in the app (classification, age_category,
  // sport_age_category) are deliberately left as raw values in both
  // languages rather than inventing a translation.
  const DIS_MAP = {'visual impairment':'إعاقة بصرية','hearing impairment':'إعاقة سمعية','physical impairment':'إعاقة جسدية','intellectual disability':'إعاقة ذهنية','intellectual impairment':'إعاقة ذهنية','spinal cord injury':'إصابة الحبل الشوكي','cerebral palsy':'شلل دماغي','amputation':'بتر','down syndrome':'متلازمة داون',"down's syndrome":'متلازمة داون','downs syndrome':'متلازمة داون','down':'متلازمة داون','autism spectrum':'التوحد','autism':'التوحد','multiple disabilities':'إعاقات متعددة','limb deficiency':'نقص الأطراف','les autres':'أخرى'}
  const tDis = d => {
    if (!d || !ar) return d || ''
    const key = d.toLowerCase().trim()
    if (DIS_MAP[key]) return DIS_MAP[key]
    for (const [k, v] of Object.entries(DIS_MAP)) {
      if (key.includes(k) || k.includes(key)) return v
    }
    return d
  }
  const STATS_DIS_AR = {
    'Physical Disability':        'الإعاقات الجسدية / الحركية',
    'Intellectual Disability':    'الإعاقة الذهنية',
    'Visual Disability':          'الإعاقة البصرية',
    'Hearing Disability':         'الإعاقة السمعية',
    'Speech & Language Disorders':'اضطرابات النطق واللغة',
    'Psychosocial Disability':    'الإعاقة النفسية والاجتماعية',
    'Multiple Disability':        'الإعاقات المتعددة',
    'Developmental Disability':   'الإعاقات النمائية',
    'Down Syndrome':              'متلازمة داون',
    'Autism':                     'اضطراب التوحد',
  }
  const tStatDis = d => { if (!d) return ''; return ar ? (STATS_DIS_AR[d] || d) : d }
  const L = (en, a) => ar ? a : en

  // Explicit per-column field resolvers — column identity always decides
  // which underlying field is read, never the export language. Language
  // only controls which *label set* is used to display that field's value
  // (status text, sport name, nationality name, etc.), and only for
  // columns that are genuinely localized content — never by silently
  // swapping one column's data into another column.
  const colMap = {
    // English Name → always the true English name field, in both languages.
    name:            a => a.name || '',
    // Arabic Name → always the true Arabic name field, in both languages.
    // (If both 'name' and 'name_ar' are selected together, they now show
    // their own distinct field instead of both collapsing onto name_ar.)
    name_ar:         a => a.name_ar || '',
    qss_number:      a => a.qss_number || '',
    id_number:       a => a.id_number || '',
    career_profile:  a => a.career_profile || '',
    sport_category:  a => {
      const rows = athleteSportsByAthlete[a.id]
      if (rows?.length) return [...new Set(rows.map(r => r.sportCategory).filter(Boolean))].map(c => ar ? (SPORT_CATEGORY_NAMES_AR[c]||c) : c).join(', ')
      return a.sport_category ? (ar ? (SPORT_CATEGORY_NAMES_AR[a.sport_category]||a.sport_category) : a.sport_category) : ''
    },
    sport: a => {
      const rows = athleteSportsByAthlete[a.id]
      if (rows?.length) {
        // Junction-sourced names are catalog form ("Para Athletics"/"SO
        // Athletics"/"Unified Athletics") — strip that prefix to match
        // SPORT_NAMES_AR's short-form keys, same convention used
        // everywhere else in this page (filters, search). Falls back to
        // the original catalog name if no Arabic translation is found,
        // never to a transliteration.
        const stripSportPrefix = (name) => name ? name.replace(/^(Para |SO |Unified )/, '') : name
        return [...new Set(rows.map(r => {
          const short = stripSportPrefix(r.sportName)
          return ar ? (SPORT_NAMES_AR[short] || r.sportName) : r.sportName
        }).filter(Boolean))].join(', ')
      }
      return a.sport ? sportLabel(a.sport, a.sport_category, ar) : ''
    },
    classification:  a => a.classification || '',
    disability:      a => tDis(a.disability),
    statistics_disability: a => tStatDis(a.statistics_disability),
    // Nationality → shared translateCountry() map (same one the live
    // Athletes page uses via tc()/useLang()), not a separate/invented
    // mapping. Falls back to the English value when no Arabic entry exists.
    nationality:     a => ar ? translateCountry(a.nationality, 'ar') : (a.nationality || ''),
    gender:          a => a.gender ? (ar ? (a.gender==='Male'?'ذكر':'أنثى') : a.gender) : '',
    dob:             a => a.dob || '',
    age:             a => a.age ?? '',
    residency_status: a => a.residency_status ? (ar ? (RESIDENCY_AR[a.residency_status]||a.residency_status) : a.residency_status) : '',
    target_category: a => a.target_category ? targetCategoryLabel(a.target_category, ar ? 'ar' : 'en') : '',
    age_category:       a => a.age_category || '',
    sport_age_category: a => a.sport_age_category || '',
    coach_id:        a => { const c = coaches.find(c => c.id === a.coach_id); return c ? (ar && c.name_ar ? c.name_ar : c.name) : '' },
    status:          a => { const es=effectiveStatus(a); return ar ? (STATUS_AR[es]||es||'') : (es||'') },
    medical_status:  a => a.medical_status || '',
    phone:           a => a.phone || '',
    email:           a => a.email || '',
    join_date:       a => a.join_date || '',
    passport_number: a => a.passport_number || '',
    passport_expiry: a => a.passport_expiry || '',
    id_expiry:       a => a.id_expiry || '',
    medals:          a => (a.medals_gold||0) + (a.medals_silver||0) + (a.medals_bronze||0),
    documents:       a => { const ds = athleteDocStatus(a.id, documents, a); return ds.key==='complete' ? (ar?'مكتمل':'Complete') : ds.key==='missing' ? (ar?`${ds.missing} ناقص`:`${ds.missing} Missing`) : (ar?'لا يوجد وثائق':'No Documents') },
    missing_documents: a => { const ds = athleteDocStatus(a.id, documents, a); return ds.key==='complete' ? '' : ds.key==='none' ? (ar?'جميع الوثائق مفقودة':'All documents missing') : ds.missingTypes.map(t => ar ? (DOC_TYPES_AR[t]||t) : t).join(', ') },
  }

  // Every value that ends up as table content is forced to a plain string
  // right here — head labels included — so nothing undefined ever reaches
  // jsPDF/autoTable's own text-processing internals.
  const safeStr = v => (v === null || v === undefined) ? '' : String(v)

  // Column ORDER: in Arabic mode the selected columns (other than the two
  // name columns) are used in reverse, so the table reads right-to-left
  // the way the rest of the Arabic site does — the first column the user
  // selected ends up rightmost, with each subsequent selected column
  // continuing toward the left. The two name columns and the photo are
  // pinned together as a group at the very right: reading right-to-left,
  // that group is Photo, then Athlete's Arabic Name, then Athlete's
  // English Name — so if both name columns are selected, the Arabic name
  // appears before (to the right of) the English name, exactly like the
  // rest of an RTL row. If neither name column is selected, photo falls
  // back to its normal leading position. English keeps photo leading and
  // the normal left-to-right selected order, unchanged. Only the name
  // columns are ever pinned like this — everything else stays dynamic.
  const visibleDefs = (allCols || []).filter(c => (visibleCols || []).includes(c.key))
  const PHOTO_COL = { key: '__photo__', label: L('Photo', 'الصورة'), isPhoto: true }
  let columns
  if (ar) {
    const otherDefs = visibleDefs.filter(c => c.key !== 'name' && c.key !== 'name_ar')
    const orderedOtherDefs = [...otherDefs].reverse()
    const nameCol = visibleDefs.find(c => c.key === 'name')
    const nameArCol = visibleDefs.find(c => c.key === 'name_ar')
    const nameGroup = [nameCol, nameArCol].filter(Boolean) // left→right: English name, then Arabic name, then Photo — so read right→left it's Photo, Arabic name, English name
    columns = nameGroup.length
      ? [...orderedOtherDefs, ...nameGroup, PHOTO_COL]
      : [PHOTO_COL, ...orderedOtherDefs]
  } else {
    columns = [PHOTO_COL, ...visibleDefs]
  }
  const photoColIndex = columns.findIndex(c => c.isPhoto)

  // Columns whose content is genuinely Arabic prose (names, sport, coach,
  // status, medical status) get the Arabic font + right alignment in
  // Arabic mode. Everything else (QSS #, IDs, phone, dates, passport
  // numbers — all Latin/numeric regardless of language) is deliberately
  // left alone, since jsPDF's RTL reversal is a naive whole-string flip
  // that would scramble digits and dates if applied to them. Indexes are
  // computed against the final `columns` array (the actual on-page order).
  const ARABIC_COL_KEYS = new Set(['name', 'name_ar', 'sport', 'coach_id', 'status', 'medical_status', 'target_category'])
  const arabicColIndexes = new Set(
    columns.reduce((acc, c, i) => { if (!c.isPhoto && ARABIC_COL_KEYS.has(c.key)) acc.push(i); return acc }, [])
  )
  // Columns that are ALWAYS real Arabic text regardless of export
  // language — 'name_ar' (Arabic Name) and 'target_category' (الفئات
  // المستهدفة, whose header and values are intentionally Arabic-only, per
  // TARGET_CATEGORY_OPTIONS). Their column indexes are tracked separately
  // so the font override below applies even in an otherwise-English
  // export, instead of falling back to Helvetica (which has no Arabic
  // glyphs and produces garbled text).
  const ALWAYS_ARABIC_COL_KEYS = new Set(['name_ar', 'target_category'])
  const alwaysArabicColIndexes = new Set(
    columns.reduce((acc, c, i) => { if (!c.isPhoto && ALWAYS_ARABIC_COL_KEYS.has(c.key)) acc.push(i); return acc }, [])
  )

  // Preload the QPC letterhead logo and every visible athlete's profile
  // photo (same photo_url field the app itself displays) as data URLs —
  // jsPDF can only embed images it already has in memory, not remote URLs.
  // Each entry resolves to null (never undefined, never throws) on any
  // failure, so downstream code only ever has to check truthiness.
  const [logoDataUrl, photoDataUrls] = await Promise.all([
    loadImageAsDataURL('/logo-qpc.png'),
    Promise.all((athletes || []).map(a => loadImageAsDataURL(a?.photo_url))),
  ])

  const doc = new jsPDF({ orientation: 'landscape', unit: 'pt', format: 'a4' })
  const pageWidth = doc.internal.pageSize.getWidth()

  // ── Arabic font (Amiri, subset) — the default Helvetica has no Arabic
  // glyphs at all, which is what produces mojibake/garbled boxes. Loaded
  // lazily so exports that will never render Arabic text don't pay for
  // this chunk. Needed not just for full Arabic exports, but also for an
  // English export that includes an intentionally-Arabic-only column
  // (Arabic Name, الفئات المستهدفة) — those cells still contain real
  // Arabic text and need the same font even though the rest of the
  // document stays Helvetica/LTR. Falls back to Helvetica (with a
  // console warning) if the font somehow fails to load, rather than
  // crashing the export.
  const needsArabicFont = ar || (visibleCols || []).some(k => ALWAYS_ARABIC_COL_KEYS.has(k))
  let arabicFontOk = false
  if (needsArabicFont) {
    try {
      const { AMIRI_REGULAR_BASE64 } = await import('../lib/fonts/AmiriFont')
      doc.addFileToVFS('Amiri-Regular.ttf', AMIRI_REGULAR_BASE64)
      doc.addFont('Amiri-Regular.ttf', 'Amiri', 'normal')
      doc.addFont('Amiri-Regular.ttf', 'Amiri', 'bold') // no bold weight available — reuse regular glyphs for the bold role
      arabicFontOk = true
    } catch (err) {
      console.error('PDF export: Arabic font failed to load, falling back to Helvetica', err)
    }
  }
  // Document-wide default font: Amiri only when the export itself is
  // Arabic. An English export stays Helvetica overall — only the specific
  // name_ar column (handled separately in didParseCell below) is forced
  // to Amiri so its Arabic text renders correctly without changing the
  // rest of the page's LTR/English styling.
  const FONT = (ar && arabicFontOk) ? 'Amiri' : 'helvetica'
  const setPdfFont = (style) => doc.setFont(FONT, style)

  // Logo box: preserve real aspect ratio, sized clearly visible in the
  // header (~1.6× the previous compact size) without stretching.
  const LOGO_MAX_H = 42, LOGO_MAX_W = 100
  let logoW = 0, logoH = 0
  if (logoDataUrl) {
    try {
      const props = doc.getImageProperties(logoDataUrl)
      const ratio = Math.min(LOGO_MAX_W / props.width, LOGO_MAX_H / props.height)
      logoW = props.width * ratio
      logoH = props.height * ratio
    } catch { /* falls back to not drawing the logo */ }
  }

  // ── Letterhead (repeated on every page via autoTable's didDrawPage) ──
  // QPC maroon/burgundy, sampled from the official logo — replaces the
  // previous blue as the report's one accent/header color, so the PDF
  // visually matches the letterhead logo instead of an unrelated color.
  const QPC_MAROON = [87, 25, 50]

  function drawHeader() {
    const topY = 14
    safeAddImage(doc, logoDataUrl, 36, topY, logoW, logoH) // no-ops cleanly if the logo failed to load
    setPdfFont('bold')
    doc.setFontSize(12.5)
    doc.setTextColor(20, 20, 20)
    doc.text(safeStr(L('Qatar Paralympic Committee', 'اللجنة البارالمبية القطرية')), pageWidth / 2, topY + 12, { align: 'center' })
    setPdfFont('normal')
    doc.setFontSize(9.5)
    doc.text(safeStr(L('Athletes List', 'قائمة الرياضيين')), pageWidth / 2, topY + 25, { align: 'center' })
    doc.setFontSize(8)
    doc.setTextColor(110, 110, 110)
    doc.text(safeStr(`${L('Season', 'الموسم')} ${getCurrentSeason()}`), pageWidth / 2, topY + 36, { align: 'center' })
    const exportDate = new Date().toISOString().slice(0, 10)
    doc.text(safeStr(`${L('Export date', 'تاريخ التصدير')}: ${exportDate}`), pageWidth - 36, topY + 10, { align: 'right' })
    if (filterSummaryText) {
      doc.setFontSize(7.5)
      doc.text(safeStr(filterSummaryText), pageWidth - 36, topY + 22, { align: 'right', maxWidth: pageWidth - 200 })
    }
    doc.setDrawColor(QPC_MAROON[0], QPC_MAROON[1], QPC_MAROON[2])
    doc.setLineWidth(1.1)
    doc.line(36, topY + 44, pageWidth - 36, topY + 44)
  }

  const HEADER_H = 76
  const PHOTO_IMG_SIZE = 18 // the actual drawn photo square — stays this size regardless of column width
  const head = [columns.map(c => safeStr(c.label))]
  const body = (athletes || []).map(a => columns.map(col => col.isPhoto ? '' : safeStr(colMap[col.key]?.(a))))

  // Give every column — including the photo column — a minimum width equal
  // to its own header label's measured text width (using the same font
  // that will actually render it), so short headers like
  // "الصورة"/"الحالة"/"رقم QSS" never wrap onto a second/third line. This
  // is only a floor: data-heavy columns (Athlete Name) still grow freely
  // beyond it via autoTable's normal content-based sizing, and the photo
  // column's actual image stays a small fixed square (PHOTO_IMG_SIZE)
  // centered in whatever width the header ends up needing — a wider photo
  // column does not mean a bigger photo. If the selected columns still
  // can't all fit their header floors within the page width, the header
  // font shrinks a little first (down to a small minimum) before any
  // wrapping would be allowed.
  const HEADER_CELL_PADDING = 10 // ~ horizontal cellPadding*2 + a small buffer
  const availableTableWidth = pageWidth - 36 - 36
  let headerFontSize = 7.5
  let colMinWidths = {}
  for (let attempt = 0; attempt < 6; attempt++) {
    doc.setFontSize(headerFontSize)
    colMinWidths = {}
    columns.forEach((c, i) => {
      // Measure each header with the font that will actually render it —
      // an always-Arabic column (Arabic Name, الفئات المستهدفة) still
      // measures with Amiri even in an English export, since Helvetica
      // has no glyph widths for Arabic text and would under/over-measure it.
      const measureFont = (arabicFontOk && ALWAYS_ARABIC_COL_KEYS.has(c.key)) ? 'Amiri' : FONT
      doc.setFont(measureFont, 'bold')
      const headerW = Math.ceil(doc.getTextWidth(safeStr(c.label))) + HEADER_CELL_PADDING
      colMinWidths[i] = c.isPhoto ? Math.max(PHOTO_IMG_SIZE + 8, headerW) : headerW
    })
    const total = Object.values(colMinWidths).reduce((sum, w) => sum + w, 0)
    if (total <= availableTableWidth || headerFontSize <= 6) break
    headerFontSize -= 0.5
  }
  const columnStyles = Object.fromEntries(
    columns.map((c, i) => [i, c.isPhoto
      ? { minCellWidth: colMinWidths[i], minCellHeight: PHOTO_IMG_SIZE + 8, halign: 'center' }
      : { minCellWidth: colMinWidths[i] }])
  )

  try {
    autoTable(doc, {
      head,
      body,
      startY: HEADER_H,
      margin: { top: HEADER_H, left: 36, right: 36, bottom: 26 },
      styles: { font: FONT, fontSize: 7.5, cellPadding: { top: 3, right: 4, bottom: 3, left: 4 }, valign: 'middle', overflow: 'linebreak', halign: ar ? 'right' : 'left', lineColor: [232, 220, 224], lineWidth: 0.4 },
      headStyles: { font: FONT, fillColor: QPC_MAROON, textColor: 255, fontStyle: 'bold', fontSize: headerFontSize, halign: ar ? 'right' : 'left', cellPadding: { top: 4, right: 4, bottom: 4, left: 4 } },
      alternateRowStyles: { fillColor: [249, 244, 245] },
      columnStyles,
      showHead: 'everyPage', // repeat table header on every page
      didDrawPage: drawHeader,
      // Right-align only the columns whose content is real Arabic prose;
      // everything else keeps left alignment even in Arabic mode (numbers/
      // dates read the same direction regardless of UI language). Note:
      // no doc.setR2L() anywhere — jsPDF's built-in Arabic shaping
      // (preProcessText) plus its always-on Unicode BiDi reordering
      // (postProcessText) already produce correct RTL order for genuine
      // Arabic runs on their own; layering a manual character-reversal on
      // top of that double-processes the text and is exactly what was
      // producing mixed/garbled output before.
      didParseCell: (data) => {
        if (data.column.index === photoColIndex) return // photo column stays centered
        // Intentionally-Arabic-only columns (Arabic Name, الفئات المستهدفة)
        // always contain real Arabic text, even in an English (LTR/
        // Helvetica) export — force them onto the Amiri font regardless of
        // export language, so they render correctly instead of falling
        // back to Helvetica's missing Arabic glyphs. Their header cells
        // get the same treatment (data.section === 'head' still matches
        // this column index), and in an English export they also stay
        // right-aligned since the text itself is Arabic.
        if (arabicFontOk && alwaysArabicColIndexes.has(data.column.index)) {
          data.cell.styles.font = 'Amiri'
          data.cell.styles.halign = 'right'
        }
        if (!ar) return
        data.cell.styles.halign = (data.section === 'head' || arabicColIndexes.has(data.column.index)) ? 'right' : 'left'
      },
      didDrawCell: (data) => {
        if (data.section === 'body' && data.column.index === photoColIndex) {
          // A missing/broken athlete photo (null in photoDataUrls) is
          // simply skipped here — the row still exports normally, just
          // without a picture in that cell.
          const dataUrl = photoDataUrls[data.row.index]
          const size = PHOTO_IMG_SIZE
          const x = data.cell.x + (data.cell.width - size) / 2
          const y = data.cell.y + (data.cell.height - size) / 2
          safeAddImage(doc, dataUrl, x, y, size, size)
        }
      },
    })

    const date = new Date().toISOString().slice(0, 10)
    const filename = `QPC_${ar ? 'الرياضيون' : 'Athletes'}_${date}.pdf`
    return { doc, filename }
  } catch (err) {
    console.error('PDF export failed', err)
    toast(ar ? 'تعذر إنشاء ملف PDF' : 'Could not generate the PDF')
    return null
  }
}

// Preview and Download both build from the exact same document — never
// two separate generators that could drift out of sync, and the temporary
// export-only athlete data (selection + PDF-only overrides) is baked into
// `athletes` by the caller before either of these runs.
async function previewAthletesListPdf(...args) {
  const result = await buildAthletesListPdfDoc(...args)
  if (!result) return null
  const blob = result.doc.output('blob')
  return { url: URL.createObjectURL(blob), blob, filename: result.filename }
}
async function downloadAthletesListPdf(...args) {
  const result = await buildAthletesListPdfDoc(...args)
  if (result) result.doc.save(result.filename)
}

function exportExcel(athletes, coaches, documents, visibleCols, allCols, lang, athleteSportsByAthlete = {}) {
  const ar = lang === 'ar'
  const STATUS_AR = {'Active':'نشط','Inactive':'غير نشط','On Leave':'في إجازة','In Competition':'في منافسة','In Training Camp':'في معسكر تدريبي','Injured':'مصاب','Under Medical Review':'تحت المراجعة الطبية','Suspended':'موقوف','Retired':'متقاعد'}
  const DIS_MAP = {'visual impairment':'إعاقة بصرية','hearing impairment':'إعاقة سمعية','physical impairment':'إعاقة جسدية','intellectual disability':'إعاقة ذهنية','intellectual impairment':'إعاقة ذهنية','spinal cord injury':'إصابة الحبل الشوكي','cerebral palsy':'شلل دماغي','amputation':'بتر','down syndrome':'متلازمة داون',"down's syndrome":'متلازمة داون','downs syndrome':'متلازمة داون','down':'متلازمة داون','autism spectrum':'التوحد','autism':'التوحد','multiple disabilities':'إعاقات متعددة','limb deficiency':'نقص الأطراف','les autres':'أخرى'}
  const tDis = d => {
    if (!d || !ar) return d||''
    const key = d.toLowerCase().trim()
    if (DIS_MAP[key]) return DIS_MAP[key]
    for (const [k,v] of Object.entries(DIS_MAP)) {
      if (key.includes(k) || k.includes(key)) return v
    }
    return d
  }
  // Same map used for the Statistics Disability column/filter inside the
  // component — exportExcel is a standalone function outside that scope, so
  // it needs its own copy rather than referencing the component's tStatDis.
  const STATS_DIS_AR = {
    'Physical Disability':        'الإعاقات الجسدية / الحركية',
    'Intellectual Disability':    'الإعاقة الذهنية',
    'Visual Disability':          'الإعاقة البصرية',
    'Hearing Disability':         'الإعاقة السمعية',
    'Speech & Language Disorders':'اضطرابات النطق واللغة',
    'Psychosocial Disability':    'الإعاقة النفسية والاجتماعية',
    'Multiple Disability':        'الإعاقات المتعددة',
    'Developmental Disability':   'الإعاقات النمائية',
    'Down Syndrome':              'متلازمة داون',
    'Autism':                     'اضطراب التوحد',
  }
  const tStatDis = d => {
    if (!d) return ''
    return ar ? (STATS_DIS_AR[d] || d) : d
  }
  const COUNTRY_MAP = {'qatar':'قطر','egypt':'مصر','algeria':'الجزائر','morocco':'المغرب','jordan':'الأردن','saudi arabia':'المملكة العربية السعودية','uae':'الإمارات','kuwait':'الكويت','bahrain':'البحرين','oman':'عُمان','iraq':'العراق','syria':'سوريا','lebanon':'لبنان','palestine':'فلسطين','yemen':'اليمن','somalia':'الصومال','sudan':'السودان','libya':'ليبيا','tunisia':'تونس','pakistan':'باكستان','india':'الهند','iran':'إيران','turkey':'تركيا','ireland':'أيرلندا','france':'فرنسا','spain':'إسبانيا','germany':'ألمانيا','uk':'المملكة المتحدة','usa':'الولايات المتحدة','ksa':'المملكة العربية السعودية'}
  const tc = n => n ? (ar ? (COUNTRY_MAP[n.toLowerCase().trim()]||n) : n) : ''

  const L = (en, a) => ar ? a : en

  const colMap = {
    name:            a => ar && a.name_ar ? a.name_ar : a.name,
    name_ar:         a => a.name_ar || '',
    qss_number:      a => a.qss_number || '',
    id_number:       a => a.id_number || '',
    career_profile:  a => a.career_profile || '',
    sport_category:  a => {
      const rows = athleteSportsByAthlete[a.id]
      if (rows?.length) return [...new Set(rows.map(r => r.sportCategory).filter(Boolean))].map(c => ar ? (SPORT_CATEGORY_NAMES_AR[c]||c) : c).join(', ')
      return a.sport_category ? (ar ? (SPORT_CATEGORY_NAMES_AR[a.sport_category]||a.sport_category) : a.sport_category) : ''
    },
    sport: a => {
      const rows = athleteSportsByAthlete[a.id]
      if (rows?.length) return [...new Set(rows.map(r => r.sportName).filter(Boolean))].join(', ')
      return a.sport ? sportLabel(a.sport, a.sport_category, ar) : ''
    },
    classification:  a => a.classification || '',
    disability:             a => tDis(a.disability),
    statistics_disability:  a => tStatDis(a.statistics_disability),
    nationality:     a => tc(a.nationality),
    gender:          a => a.gender ? (ar ? (a.gender==='Male'?'ذكر':'أنثى') : a.gender) : '',
    dob:             a => a.dob || '',
    age_category:       a => a.age_category || '',
    sport_age_category: a => a.sport_age_category || '',
    coach_id:        a => { const c = coaches.find(c => c.id === a.coach_id); return c ? (ar && c.name_ar ? c.name_ar : c.name) : '' },
    status:          a => { const es=effectiveStatus(a); return ar ? (STATUS_AR[es]||es||'') : (es||'') },
    medical_status:  a => a.medical_status || '',
    phone:           a => a.phone || '',
    email:           a => a.email || '',
    join_date:       a => a.join_date || '',
    passport_number: a => a.passport_number || '',
    passport_expiry: a => a.passport_expiry || '',
    id_expiry:       a => a.id_expiry || '',
    medals:          a => (a.medals_gold||0) + (a.medals_silver||0) + (a.medals_bronze||0),
    documents:       a => { const ds = athleteDocStatus(a.id, documents, a); return ds.key==='complete' ? (ar?'مكتمل':'Complete') : ds.key==='missing' ? (ar?`${ds.missing} ناقص`:`${ds.missing} Missing`) : (ar?'لا يوجد وثائق':'No Documents') },
    missing_documents: a => { const ds = athleteDocStatus(a.id, documents, a); return ds.key==='complete' ? '' : ds.key==='none' ? (ar?'جميع الوثائق مفقودة':'All documents missing') : ds.missingTypes.map(t => ar ? (DOC_TYPES_AR[t]||t) : t).join(', ') },
    target_category: a => a.target_category ? targetCategoryLabel(a.target_category, ar ? 'ar' : 'en') : '',
  }

  // Preserve ALL_COLS' own order (identity → sport → personal → status →
  // documents → performance) rather than whatever order the caller's
  // visibleCols array happens to be in.
  const visibleDefs = allCols.filter(c => visibleCols.includes(c.key))
  const DATE_KEYS = new Set(['dob', 'join_date', 'passport_expiry', 'id_expiry'])
  const rows = athletes.map(a => {
    const row = {}
    visibleDefs.forEach(col => {
      const raw = colMap[col.key]?.(a)
      if (DATE_KEYS.has(col.key) && raw) {
        // Real Excel date value (not a text string) so spreadsheet users get
        // proper date sorting/filtering — falls back to blank cleanly when
        // the stored value isn't a valid date.
        const d = new Date(raw)
        row[col.label] = isNaN(d.getTime()) ? (raw || '') : d
      } else {
        row[col.label] = (raw === null || raw === undefined) ? '' : raw
      }
    })
    return row
  })
  const ws = XLSX.utils.json_to_sheet(rows, { cellDates: true })
  // Apply a readable date format to any column recognized as a date so
  // Excel doesn't show its own default numeric/date serial formatting.
  const dateColIdxs = visibleDefs.map((c, i) => DATE_KEYS.has(c.key) ? i : -1).filter(i => i >= 0)
  if (dateColIdxs.length) {
    const range = XLSX.utils.decode_range(ws['!ref'])
    for (let R = range.s.r + 1; R <= range.e.r; R++) {
      for (const C of dateColIdxs) {
        const cellRef = XLSX.utils.encode_cell({ r: R, c: C })
        const cell = ws[cellRef]
        if (cell && cell.t === 'd') cell.z = 'yyyy-mm-dd'
      }
    }
  }
  const wb = XLSX.utils.book_new()
  ws['!cols'] = visibleDefs.map(() => ({ wch: 20 }))
  XLSX.utils.book_append_sheet(wb, ws, ar ? 'الرياضيون' : 'Athletes')
  const date = new Date().toISOString().slice(0,10)
  XLSX.writeFile(wb, `QPC_${ar?'الرياضيون':'Athletes'}_${date}.xlsx`)
}

async function downloadAllDocuments(athleteName, myDocs, setDownloadingAll, ar, canSeeMissionPassport) {
  if (!myDocs.length) return
  setDownloadingAll(true)
  try {
    const zip = new JSZip()
    const usedNames = {}
    for (const doc of myDocs) {
      if (doc.type === 'Mission Passport' && !canSeeMissionPassport) continue
      try {
        const res = await fetch(doc.file_url)
        const blob = await res.blob()
        const ext = (doc.name.split('.').pop() || 'bin')
        const folder = (doc.type || 'Other').replace(/[\\/:*?"<>|]/g, '_')
        const base = `${athleteName.replace(/\s+/g,'_')}_${doc.type.replace(/\s+/g,'_')}`
        const key = `${folder}/${base}`
        usedNames[key] = (usedNames[key] || 0) + 1
        const suffix = usedNames[key] > 1 ? `_${usedNames[key]}` : ''
        zip.file(`${folder}/${base}${suffix}.${ext}`, blob)
      } catch {
        // skip this file, continue with the rest
      }
    }
    const blob = await zip.generateAsync({ type: 'blob' })
    const a = document.createElement('a')
    a.href = URL.createObjectURL(blob)
    a.download = `${athleteName.replace(/\s+/g,'_')}_Documents.zip`
    document.body.appendChild(a)
    a.click()
    document.body.removeChild(a)
    URL.revokeObjectURL(a.href)
  } catch (e) {
    toast(ar ? 'فشل تنزيل الوثائق' : 'Failed to download documents', 'error')
  } finally {
    setDownloadingAll(false)
  }
}

async function downloadDoc(url, athleteName, docType, originalName) {
  try {
    const res  = await fetch(url)
    const blob = await res.blob()
    const ext  = originalName.split('.').pop()
    const filename = `${athleteName.replace(/\s+/g,'_')}_${docType.replace(/\s+/g,'_')}.${ext}`
    const a = document.createElement('a')
    a.href = URL.createObjectURL(blob)
    a.download = filename
    document.body.appendChild(a)
    a.click()
    document.body.removeChild(a)
    URL.revokeObjectURL(a.href)
  } catch (e) {
    window.open(url, '_blank')
  }
}

function formatFriendlyDate(dateStr, ar) {
  if (!dateStr) return null
  const d = new Date(dateStr)
  if (isNaN(d.getTime())) return dateStr
  return d.toLocaleDateString(ar ? 'ar-QA' : 'en-GB', { day: 'numeric', month: 'short', year: 'numeric' })
}

function calcAge(dob) {
  if (!dob) return null
  const today = new Date()
  const birth = new Date(dob)
  let age = today.getFullYear() - birth.getFullYear()
  const m = today.getMonth() - birth.getMonth()
  if (m < 0 || (m === 0 && today.getDate() < birth.getDate())) age--
  return age
}

const RESIDENCY_AR = {'Qatari Male':'قطري','Qatari Female':'قطرية','Resident Male':'مقيم','Resident Female':'مقيمة','Professional Male':'محترف','Professional Female':'محترفة','Born in Qatar':'مواليد قطر','Qatari Mother':'أم قطرية'}

function calcYearsActive(joinDate) {
  if (!joinDate) return null
  const today = new Date()
  const joined = new Date(joinDate)
  const years = today.getFullYear() - joined.getFullYear()
  const months = today.getMonth() - joined.getMonth()
  const totalMonths = years * 12 + months
  if (totalMonths < 12) return `${totalMonths} month${totalMonths !== 1 ? 's' : ''}`
  const y = Math.floor(totalMonths / 12)
  const m = totalMonths % 12
  return m > 0 ? `${y}y ${m}mo` : `${y} year${y !== 1 ? 's' : ''}`
}

function getPersonalBests(results) {
  const bests = {}
  results.forEach(r => {
    if (!r.discipline || !r.result) return
    if (!bests[r.discipline]) {
      bests[r.discipline] = r
    } else {
      // keep the one with better position, or gold over silver etc
      const medalRank = { gold: 1, silver: 2, bronze: 3, null: 4 }
      const cur = medalRank[bests[r.discipline].medal] || 4
      const next = medalRank[r.medal] || 4
      if (next < cur) bests[r.discipline] = r
    }
  })
  return Object.values(bests)
}


function AthleteCoachHistory({ athleteId, coaches, employees, lang }) {
  const [history, setHistory] = useState([])
  const ar = lang === 'ar'
  const L = (en, a) => ar ? a : en

  useEffect(() => {
    if (!athleteId) return
    supabase.from('athlete_coach_history')
      .select('*')
      .eq('athlete_id', String(athleteId))
      .eq('is_current', false)
      .order('start_date', { ascending: false })
      .then(({ data }) => setHistory(data || []))
  }, [athleteId])

  if (!history.length) return null

  return (
    <div style={{ marginTop: 12, borderTop: '1px solid var(--border)', paddingTop: 10 }}>
      <div style={{ fontSize: 11, fontWeight: 600, color: 'var(--text3)', textTransform: 'uppercase', letterSpacing: '.05em', marginBottom: 8 }}>
        {L('Previous coaches', 'المدربون السابقون')}
      </div>
      {history.map(h => {
        // Look in both coaches and employees
        const pc = [...(coaches||[]), ...(employees||[])].find(c => String(c.id) === String(h.coach_id))
        if (!pc) return null
        return (
          <div key={h.id} style={{ display: 'flex', alignItems: 'center', gap: 8, padding: '5px 0', fontSize: 12 }}>
            <div style={{ width: 6, height: 6, borderRadius: '50%', background: 'var(--border)', flexShrink: 0 }} />
            <span style={{ fontWeight: 500 }}>{ar && pc.name_ar ? pc.name_ar : pc.name}</span>
            {(h.start_date || h.end_date) && (
              <span style={{ color: 'var(--text3)' }}>
                {h.start_date ? h.start_date.slice(0,7) : ''}{h.end_date ? ' → ' + h.end_date.slice(0,7) : ''}
              </span>
            )}
          </div>
        )
      })}
    </div>
  )
}

export default function Athletes({ athletes, coaches, employees, results, documents, events, registrations, onRefresh, onNav, initAthleteId, initStatusFilter, onConsumeNavState, navState, profile, pageTitle, isAllAthletesView = false, sportsList = [] }) {
  const { tx, lang, tc } = useLang()

  // Bulk athlete_sports fetch — one query for the whole table (not one per
  // athlete/row), used to render the multi-sport/category/coach chips.
  // Keyed by athlete_id -> [{ sport_id, sport_name, sport_category, coach_id, coach_name, coach_name_ar }].
  const [athleteSportsByAthlete, setAthleteSportsByAthlete] = useState({})
  async function refreshAthleteSportsByAthlete() {
    const { data, error } = await supabase.from('athlete_sports')
      .select('id, athlete_id, sport_id, coach_id, is_primary, sports(name, category), coaches(name, name_ar)')
    if (error) return
    const grouped = {}
    for (const row of (data || [])) {
      if (!grouped[row.athlete_id]) grouped[row.athlete_id] = []
      grouped[row.athlete_id].push({
        rowId: row.id,
        isPrimary: !!row.is_primary,
        sportId: row.sport_id,
        sportName: row.sports?.name || null,
        sportCategory: row.sports?.category || null,
        coachId: row.coach_id,
        coachName: row.coaches?.name || null,
        coachNameAr: row.coaches?.name_ar || null,
      })
    }
    setAthleteSportsByAthlete(grouped)
  }
  useEffect(() => { refreshAthleteSportsByAthlete() }, [])

  // Case-insensitive disability translation
  const DIS_MAP = {
    'visual impairment':'إعاقة بصرية', 'visual':'إعاقة بصرية',
    'hearing impairment':'إعاقة سمعية', 'hearing':'إعاقة سمعية',
    'physical impairment':'إعاقة جسدية', 'physical':'إعاقة جسدية',
    'intellectual disability':'إعاقة ذهنية', 'intellectual impairment':'إعاقة ذهنية',
    'intellectual':'إعاقة ذهنية',
    'spinal cord injury':'إصابة الحبل الشوكي', 'spinal cord':'إصابة الحبل الشوكي',
    'cerebral palsy':'شلل دماغي', 'cerebral':'شلل دماغي',
    'amputation':'بتر',
    'limb deficiency':'نقص الأطراف', 'limb':'نقص الأطراف',
    'les autres':'أخرى', 'other':'أخرى',
    'down syndrome':'متلازمة داون', "down's syndrome":'متلازمة داون',
    'downs syndrome':'متلازمة داون', 'down':'متلازمة داون',
    'autism spectrum disorder':'التوحد', 'autism spectrum':'التوحد', 'autism':'التوحد',
    'multiple disabilities':'إعاقات متعددة', 'multiple':'إعاقات متعددة',
  }
  const tDis = (d) => {
    if (!d || lang==='en') return d
    const key = d.toLowerCase().trim()
    if (DIS_MAP[key]) return DIS_MAP[key]
    // partial match
    for (const [k, v] of Object.entries(DIS_MAP)) {
      if (key.includes(k) || k.includes(key)) return v
    }
    return d
  }

  // ── Statistics Disability — 10-category ministry/IPC reporting classification ──
  const STATS_DIS_OPTIONS = [
    'Physical Disability',
    'Intellectual Disability',
    'Visual Disability',
    'Hearing Disability',
    'Speech & Language Disorders',
    'Psychosocial Disability',
    'Multiple Disability',
    'Developmental Disability',
    'Down Syndrome',
    'Autism',
  ]
  const STATS_DIS_AR = {
    'Physical Disability':        'الإعاقات الجسدية / الحركية',
    'Intellectual Disability':    'الإعاقة الذهنية',
    'Visual Disability':          'الإعاقة البصرية',
    'Hearing Disability':         'الإعاقة السمعية',
    'Speech & Language Disorders':'اضطرابات النطق واللغة',
    'Psychosocial Disability':    'الإعاقة النفسية والاجتماعية',
    'Multiple Disability':        'الإعاقات المتعددة',
    'Developmental Disability':   'الإعاقات النمائية',
    'Down Syndrome':              'متلازمة داون',
    'Autism':                     'اضطراب التوحد',
  }
  const tStatDis = (d) => {
    if (!d) return ''
    return lang === 'ar' ? (STATS_DIS_AR[d] || d) : d
  }

  const [search, setSearch]         = useState('')
  const [sort, setSort]             = useState('name-asc')
  const [selected, setSelected]     = useState(initAthleteId ?? null)
  const [pendingStatusSave, setPendingStatusSave] = useState(null)
  const selectedAthleteForRoles = athletes.find(x => x.id === selected)
  const { roles: personRolesAthlete } = usePersonRoles(selectedAthleteForRoles?.person_id)
  const [scrollToDocs, setScrollToDocs] = useState(false)
  useEffect(() => {
    if (selected && scrollToDocs) {
      const el = document.getElementById('athlete-documents-section')
      if (el) { el.scrollIntoView({ behavior:'smooth', block:'start' }) }
      setScrollToDocs(false)
    }
  }, [selected, scrollToDocs])

  // Fetches this athlete's shared identity documents (Photo/Original
  // Passport/Qatar ID) from person_shared_documents — merged into the
  // normal Documents section below via mergeDocuments(), never shown as a
  // separate card.
  useEffect(() => {
    if (!selectedAthleteForRoles?.person_id) { setSharedDocs([]); return }
    let cancelled = false
    supabase.from('person_shared_documents').select('*').eq('person_id', selectedAthleteForRoles.person_id)
      .then(({ data }) => { if (!cancelled) setSharedDocs(data || []) })
    return () => { cancelled = true }
  }, [selectedAthleteForRoles?.person_id])
  const [form, setForm]             = useState(null)
  const [confirm, setConfirm]       = useState(null)
  const [medalModal, setMedalModal] = useState(null)
  const [uploading, setUploading]   = useState(false)
  const [docUploading, setDocUploading] = useState(false)
  const [bulkOpen, setBulkOpen] = useState(false)
  const [selectedIds, setSelectedIds] = useState(new Set())
  const [bulkExportOpen, setBulkExportOpen] = useState(false)
  const [exportSelectMode, setExportSelectMode] = useState(false)
  const [docType, setDocType]       = useState('')
  const [sharedDocs, setSharedDocs] = useState([])
  const [documentsExpanded, setDocumentsExpanded] = useState(true)
  const [competitionExpanded, setCompetitionExpanded] = useState(true)
  const [careerExpanded, setCareerExpanded] = useState(true)
  const [downloadingAll, setDownloadingAll] = useState(false)
  const [docDropOpen, setDocDropOpen] = useState(false)
  const [docConfirm, setDocConfirm] = useState(null)
  const [uploadChoice, setUploadChoice] = useState(null) // { file, type, existing: [...] } — pending Replace/Add/Cancel decision
  const [notes, setNotes]           = useState('')
  const [savingNotes, setSavingNotes] = useState(false)
  const [notesSavedAt, setNotesSavedAt] = useState(null)
  const [notesChanged, setNotesChanged] = useState(false)
  const [editMode, setEditMode]     = useState(false)
  const [edits, setEdits]           = useState({})
  const [multiSportEdits, setMultiSportEdits] = useState({}) // { [athleteId]: [{sportId, sportName, sportCategory, coachId}] } — pending full sport-assignment set, only for rows touched via the multi-sport popover
  // { [athleteId]: {sportId, sportName, sportCategory} | null } — pending
  // selection from the white "Sport" dropdown. Always carries a real
  // sports.id (never a legacy name string) so saving never needs to
  // re-resolve a catalog row from text; `null` means explicitly cleared
  // to blank, distinct from "untouched" (absent from this map).
  const [primarySportEdits, setPrimarySportEdits] = useState({})
  const [multiSportPopoverId, setMultiSportPopoverId] = useState(null) // athlete id whose "manage sports" popover is open (one at a time)
  const multiSportPopoverRef = useRef(null)

  // Click anywhere outside the open "Manage sports" popover closes it —
  // no need to scroll down to find a Done button when the list is long.
  useEffect(() => {
    if (multiSportPopoverId === null) return
    function onOutside(ev) {
      if (multiSportPopoverRef.current && !multiSportPopoverRef.current.contains(ev.target)) {
        setMultiSportPopoverId(null)
      }
    }
    document.addEventListener('mousedown', onOutside)
    return () => document.removeEventListener('mousedown', onOutside)
  }, [multiSportPopoverId])
  const [savingAll, setSavingAll]   = useState(false)
  const [generatingReport, setGeneratingReport] = useState(false)
  const [pdfExporting, setPdfExporting] = useState(false)
  const [showExportSelector, setShowExportSelector] = useState(false)
  const [exportMenuOpen, setExportMenuOpen] = useState(false)
  const exportMenuRef = useRef(null)
  useEffect(() => {
    if (!exportMenuOpen) return
    const onDown = e => { if (exportMenuRef.current && !exportMenuRef.current.contains(e.target)) setExportMenuOpen(false) }
    const onKey = e => { if (e.key === 'Escape') setExportMenuOpen(false) }
    document.addEventListener('mousedown', onDown); document.addEventListener('touchstart', onDown); document.addEventListener('keydown', onKey)
    return () => { document.removeEventListener('mousedown', onDown); document.removeEventListener('touchstart', onDown); document.removeEventListener('keydown', onKey) }
  }, [exportMenuOpen])
  const [pdfListPreview, setPdfListPreview] = useState(null) // { url, blob, filename }
  function closePdfListPreview() {
    if (pdfListPreview?.url) URL.revokeObjectURL(pdfListPreview.url)
    setPdfListPreview(null)
  }
  // Coaches only ever see their own athletes here (already filtered before this
  // page even receives them), so the Sport and Coach columns are pure repetition
  // of things they already know — default them out for coaches, but keep them
  // available for admin, who's looking across everyone. Shared between the
  // initial state below and the column picker's "Default" reset button, so the
  // two can't drift apart.
  const COACH_DEFAULT_COLS = ['name','classification','nationality','status','medals','documents']
  const DEFAULT_COLS_ADMIN = ['name','sport','coach_id','status','medical_status','passport_expiry','id_expiry']
  // Coach/Employee accounts get a fixed, non-configurable column set (per
  // the directory read-only view spec) — 'name' itself is the always-shown
  // sticky column, these are the additional ones.
  // Explicitly derived from the centralized canViewAthleteDetails()
  // permission helper (src/lib/permissions.js), NOT from "does this role
  // fail to match a list of restricted role strings". That distinction
  // matters: Medical Staff's access here is now an intentional grant from
  // the shared permission source of truth, not an accidental side effect
  // of being a role string nobody had blacklisted yet. It also means any
  // future narrowing of what full detail access even shows (e.g. hiding
  // financial/disciplinary/federation-only sections from Medical Staff
  // specifically, without touching Read-Only Admin) has one obvious place
  // to branch from — this same helper — rather than another ad hoc flag.
  //
  // The Coach "My Athletes" exception is deliberately kept separate from
  // canViewAthleteDetails(profile) (which, called with no specific athlete,
  // correctly returns false for Coach — general/all-athletes lists are
  // never Coach's own roster): every row on this page when NOT
  // isAllAthletesView is already guaranteed (by App.jsx's myAthletes
  // filter) to belong to this coach, so the page-level "am I looking at my
  // own roster" flag is the correct, explicit substitute for a per-row
  // canViewAthleteDetails(profile, athlete) check here.
  const canViewDetails = canViewAthleteDetails(profile) || (profile?.role === 'coach' && !isAllAthletesView)
  const restrictedView = !canViewDetails
  const RESTRICTED_COLS = ['name', 'name_ar', 'sport', 'disability', 'nationality', 'gender', 'age', 'coach_id', 'status']
  const COLS_STORAGE_KEY = 'qpc_athletes_visible_cols_v2'
  // The always-selected/locked identity column follows the current UI
  // language — 'name' (Athlete's English Name) in English, 'name_ar'
  // (اسم اللاعب بالعربي) in Arabic. The other name column stays optional
  // either way, never force-added or force-removed.
  const primaryNameKey = lang === 'ar' ? 'name_ar' : 'name'
  function loadStoredCols(fallback) {
    if (restrictedView) return RESTRICTED_COLS
    try {
      const raw = localStorage.getItem(COLS_STORAGE_KEY)
      if (!raw) return fallback
      const parsed = JSON.parse(raw)
      if (!Array.isArray(parsed) || parsed.length === 0) return fallback
      if (!parsed.every(k => typeof k === 'string')) return fallback
      return parsed.includes(primaryNameKey) ? parsed : [primaryNameKey, ...parsed]
    } catch {
      return fallback
    }
  }
  const [visibleCols, setVisibleColsRaw] = useState(
    loadStoredCols(profile?.role === 'coach' ? COACH_DEFAULT_COLS : DEFAULT_COLS_ADMIN)
  )
  function setVisibleCols(next) {
    if (restrictedView) return // column set is fixed for Coach/Employee — no picker, no override
    setVisibleColsRaw(prev => {
      const resolved = typeof next === 'function' ? next(prev) : next
      try { localStorage.setItem(COLS_STORAGE_KEY, JSON.stringify(resolved)) } catch {}
      return resolved
    })
  }
  // A language switch doesn't remount this component, so the initial
  // loadStoredCols() force-include above only covers the language active
  // at mount time — this keeps it correct if the person switches
  // language mid-session, without touching the other (now-optional) name
  // column's own selection state.
  useEffect(() => {
    if (restrictedView) return
    setVisibleColsRaw(prev => prev.includes(primaryNameKey) ? prev : [primaryNameKey, ...prev])
  }, [primaryNameKey, restrictedView])
  const [colPickerOpen, setColPickerOpen] = useState(false)
  const colPickerRef = useRef(null)
  useEffect(() => {
    if (!colPickerOpen) return
    function onOutside(e) { if (colPickerRef.current && !colPickerRef.current.contains(e.target)) setColPickerOpen(false) }
    function onEscape(e) { if (e.key === 'Escape') setColPickerOpen(false) }
    document.addEventListener('mousedown', onOutside)
    document.addEventListener('keydown', onEscape)
    return () => { document.removeEventListener('mousedown', onOutside); document.removeEventListener('keydown', onEscape) }
  }, [colPickerOpen])
  const [colFilters, setColFilters] = useState({})
  const [activeFiltersOpen, setActiveFiltersOpen] = useState(false)
  const activeFiltersRef = useRef(null)
  useEffect(() => {
    if (!activeFiltersOpen) return
    function onOutside(e) { if (activeFiltersRef.current && !activeFiltersRef.current.contains(e.target)) setActiveFiltersOpen(false) }
    function onEscape(e) { if (e.key === 'Escape') setActiveFiltersOpen(false) }
    document.addEventListener('mousedown', onOutside)
    document.addEventListener('keydown', onEscape)
    return () => { document.removeEventListener('mousedown', onOutside); document.removeEventListener('keydown', onEscape) }
  }, [activeFiltersOpen])
  const photoInput = useRef(null)
  const docInput   = useRef(null)
  const [cropFile, setCropFile] = useState(null) // { athleteId, file } pending crop
  useEffect(() => {
    if (initAthleteId != null) {
      setSelected(initAthleteId)
      onConsumeNavState?.('athleteId') // one-time "open this athlete" intent — must not reapply on a later remount
    }
    // Routed here from elsewhere (e.g. a Dashboard KPI card) with a status
    // to pre-filter by — applied through the same colFilters the visible
    // per-column "Status" dropdown reads, so it's never an invisible
    // filter: the dropdown itself shows the selection, and it counts
    // through the exact same active-filters mechanism as a manual pick.
    // Consumed exactly once: immediately cleared from the parent's
    // navState so a later remount (global Refresh button, an unrelated
    // nav-reset, etc.) can never silently reapply it after the person has
    // changed or cleared the filter themselves.
    if (initStatusFilter) {
      setColFilters(f => ({ ...f, status: [initStatusFilter] }))
      onConsumeNavState?.('statusFilter')
    }
  }, [initAthleteId, initStatusFilter])

  // Reset everything when nav clicked while already on athletes page — but
  // not when the caller also asked to open a specific athlete (initAthleteId),
  // e.g. this same page being reused for "My Profile": that explicit intent
  // must always win over the generic reset signal from sidebar navigation.
  useEffect(() => {
    if (navState?.reset && initAthleteId == null) {
      setSelected(null)
      setSearch('')
      setSort('name-asc')
      setColFilters({})
    }
  }, [navState, initAthleteId])

  // Close doc dropdown on outside click
  useEffect(() => {
    if (!docDropOpen) return
    const close = () => setDocDropOpen(false)
    document.addEventListener('mousedown', close)
    return () => document.removeEventListener('mousedown', close)
  }, [docDropOpen])

  // sync notes when selected athlete changes
  useEffect(() => {
    if (selected) {
      const a = athletes.find(x => String(x.id) === String(selected))
      setNotes(a?.notes || '')
      setNotesChanged(false)
    }
  }, [selected, athletes])

  function resetFilters() {
    setSearch('')
    setSort('name-asc')
    setColFilters({})
  }

  // ── Single source of truth for "what filters are currently active" ──
  // Both the "N active filters" badge and the Active Filters viewer read
  // from this exact same list, so they can never disagree — and since it's
  // built purely from `search` + `colFilters` (the only filter state that
  // has a real, visible UI control), there is no way for a filter to be
  // "active" without also being visible and identifiable here. Sorting is
  // deliberately excluded — it changes order, not which rows match.
  // Mirrors the same label/value formatting used by each column's own
  // inline dropdown (see LABEL_FNS further down) so the viewer always
  // matches what's shown in the table header.
  const FILTER_LABELS = {
    sport_category: tx('athletes.sportCategory','Sport Category'),
    sport: tx('form.sport','Sport'),
    status: tx('athletes.status','Status'),
    gender: tx('athletes.gender','Gender'),
    nationality: tx('athletes.nationality','Nationality'),
    disability: tx('form.disability','Disability'),
    statistics_disability: lang==='ar' ? 'الإعاقة الإحصائية' : 'Statistics disability',
    age_category: tx('athletes.ageCategory','Age Category'),
    sport_age_category: tx('athletes.sportAgeCategory','Sport Age Cat.'),
    target_category: lang==='ar' ? 'الفئات المستهدفة' : 'Targeted Athletes',
    medical_status: tx('athletes.medicalStatus','Medical Status'),
    coachName: tx('athletes.coach','Coach'),
    documents: tx('athletes.documents','Documents'),
  }
  const FILTER_VALUE_LABELS = {
    sport: s => sportLabel(s, null, lang==='ar'),
    sport_category: s => (lang==='ar' ? (SPORT_CATEGORY_NAMES_AR[s]||s) : s),
    status: s => ({ 'Active':tx('status.active','Active'), 'On Leave':lang==='ar'?'في إجازة':'On Leave', 'In Competition':lang==='ar'?'في منافسة':'In Competition', 'In Training Camp':lang==='ar'?'في معسكر تدريبي':'In Training Camp', 'Inactive':tx('status.inactive','Inactive'), 'Injured':lang==='ar'?'مصاب':'Injured', 'Under Medical Review':lang==='ar'?'تحت المراجعة الطبية':'Under Medical Review', 'Suspended':lang==='ar'?'موقوف':'Suspended', 'Retired':lang==='ar'?'متقاعد':'Retired' }[s] || s),
    gender: s => ({ 'Male':tx('form.male','Male'), 'Female':tx('form.female','Female') }[s] || s),
    nationality: s => tc(s),
    disability: s => (lang==='ar' ? (tDis(s)||s) : s),
    statistics_disability: s => tStatDis(s),
    coachName: s => (coaches.find(c => c.name === s)?.[lang==='ar' ? 'name_ar' : 'name'] || s),
    medical_status: s => ({ 'None': lang==='ar'?'بدون':'None', 'Screening': lang==='ar'?'الفحص':'Screening', 'Medical Certificate': lang==='ar'?'شهادة طبية':'Medical Certificate' }[s] || s),
    documents: s => ({ 'Complete': lang==='ar'?'مكتمل':'Complete', 'Missing': lang==='ar'?'ناقص':'Missing Documents', 'None': lang==='ar'?'لا يوجد وثائق':'No Documents' }[s] || s),
    target_category: s => targetCategoryLabel(s, lang),
  }
  const formatFilterValue = (key, v) => v === 'Blank' ? (lang==='ar' ? 'فارغ' : 'Blank') : (FILTER_VALUE_LABELS[key]?.(v) ?? v)
  const activeFilters = [
    ...(search ? [{ key: '__search__', label: lang==='ar' ? 'بحث' : 'Search', value: `"${search}"`, clear: () => setSearch('') }] : []),
    ...Object.entries(colFilters)
      .filter(([, v]) => Array.isArray(v) && v.length > 0)
      .map(([key, values]) => ({
        key,
        // A colFilters key with no known label still shows up here (using
        // the raw key as a fallback) rather than being silently dropped —
        // an unrecognized/stale filter must stay visible and removable,
        // never invisible.
        label: FILTER_LABELS[key] || key,
        value: values.map(v => formatFilterValue(key, v)).join(', '),
        clear: () => setColFilters(f => { const next = { ...f }; delete next[key]; return next }),
      })),
  ]
  const activeFilterCount = activeFilters.length
  const hasActiveFilters = activeFilterCount > 0

  // Show every known sport (Paralympic + Special Olympics), not just ones currently
  // in use — so a sport with zero athletes today is still findable once someone new
  // is added under it. Includes both the legacy athletes.sport field and every
  // sport actually assigned via athlete_sports (prefix-stripped to the same
  // short-name convention used everywhere else), so a real assignment is never
  // missing from the filter just because the static SPORTS catalog doesn't
  // happen to include that exact value (e.g. the "Special Olympics" catch-all).
  const stripSportPrefixForFilter = (name) => name ? name.replace(/^(Para |SO |Unified )/, '') : name
  const junctionSportNames = Object.values(athleteSportsByAthlete).flat().map(r => stripSportPrefixForFilter(r.sportName)).filter(Boolean)
  const sportsInData = new Set([...athletes.map(a => a.sport).filter(Boolean), ...junctionSportNames])
  const sports = ['All sports', ...SPORTS, ...[...sportsInData].filter(s => !SPORTS.includes(s))]
  const sportCategories = ['All categories', ...SPORT_CATEGORIES]

  // ── Global search ── every field below is included, normalized (lowercased,
  // trimmed, safely stringified), and searched even when its column is hidden.
  // Memoized per-athlete so this isn't rebuilt on every keystroke — only when
  // the underlying data actually changes.
  const searchableValues = useMemo(() => {
    const map = new Map()
    const STATUS_LABELS = {'Active':'active','Inactive':'inactive','On Leave':'on leave','In Competition':'in competition','In Training Camp':'in training camp','Injured':'injured','Under Medical Review':'under medical review','Suspended':'suspended','Retired':'retired'}
    for (const a of athletes) {
      const coach = coaches.find(c => c.id === a.coach_id)
      const assignedRows = athleteSportsByAthlete[a.id] || []
      const assignedSportNames = assignedRows.map(r => r.sportName).filter(Boolean)
      const assignedSportCategories = assignedRows.map(r => r.sportCategory).filter(Boolean)
      const assignedCoachNames = assignedRows.flatMap(r => [r.coachName, r.coachNameAr]).filter(Boolean)
      const parts = [
        a.name, a.name_ar, a.qss_number, a.id_number, a.career_profile,
        a.sport_category, a.sport, ...assignedSportCategories, ...assignedSportNames, a.classification, a.disability, a.statistics_disability,
        a.nationality, a.gender, coach?.name, coach?.name_ar, ...assignedCoachNames, a.club,
        a.status, effectiveStatus(a), a.medical_status,
        a.phone, a.email, a.passport_number, a.passport_expiry, a.id_expiry,
        a.join_date, a.age_category, a.sport_age_category, calcAge(a.dob), a.residency_status, a.target_category,
      ]
      const text = buildSearchText(...parts)
      map.set(a.id, text)
    }
    return map
  }, [athletes, coaches, athleteSportsByAthlete])

  // Matches a field against an array of selected filter values (OR'd) —
  // empty/missing array means "no filter, everything matches". "Blank"
  // matches falsy field values and can appear alongside real values.
  function matchMulti(selectedValues, fieldValue) {
    if (!selectedValues || selectedValues.length === 0) return true
    return selectedValues.some(v => v === 'Blank' ? !fieldValue : fieldValue === v)
  }

  // Single predicate builder reused by both the main filtered list and the
  // per-option counts shown inside each MultiSelectFilter dropdown.
  // `skipColKey` excludes one colFilters column's own selection from the
  // check — so opening a dropdown shows what each option WOULD yield given
  // every other active filter (search, quick filters, other columns), not
  // a count that's already collapsed by that same column's current pick.
  function passesAthleteFilters(a, q, skipColKey) {
    const skip = (key) => key === skipColKey
    // Multi-sport aware: an athlete matches a sport filter if ANY of their
    // athlete_sports assignments match — never just the legacy single
    // athletes.sport field. Falls back to the legacy field only for an
    // athlete with no junction rows yet (not-yet-migrated data).
    const athleteSportRows = athleteSportsByAthlete[a.id]
    // sports.name uses the full catalog form ("Para Athletics" / "SO
    // Athletics" / "Unified Athletics"), but every filter/dropdown in this
    // app (SPORTS_BY_CATEGORY, colFilters, the sport <select>) uses the
    // short form ("Athletics") — strip the catalog prefix so junction-
    // sourced names match the same convention the rest of the page uses.
    const stripSportPrefix = (name) => name ? name.replace(/^(Para |SO |Unified )/, '') : name
    const athleteSportNames = athleteSportRows?.length ? athleteSportRows.map(r => stripSportPrefix(r.sportName)).filter(Boolean) : (a.sport ? [a.sport] : [])
    const athleteSportCategories = athleteSportRows?.length ? athleteSportRows.map(r => r.sportCategory).filter(Boolean) : (a.sport_category ? [a.sport_category] : [])
    return (
      !!a.name && // exclude blank names
      (!q || matchesSearch(searchableValues.get(a.id) || '', q)) &&
      (skip('sport_category') || !colFilters.sport_category?.length || athleteSportCategories.some(cat => matchMulti(colFilters.sport_category, cat))) &&
      (skip('sport') || !colFilters.sport?.length || athleteSportNames.some(s => matchMulti(colFilters.sport, s))) &&
      (skip('status') || matchMulti(colFilters.status, effectiveStatus(a))) &&
      (skip('gender') || matchMulti(colFilters.gender, a.gender)) &&
      (skip('nationality') || matchMulti(colFilters.nationality, a.nationality)) &&
      (skip('disability') || matchMulti(colFilters.disability, a.disability)) &&
      (skip('statistics_disability') || matchMulti(colFilters.statistics_disability, a.statistics_disability)) &&
      (skip('age_category') || matchMulti(colFilters.age_category, a.age_category)) &&
      (skip('sport_age_category') || matchMulti(colFilters.sport_age_category, a.sport_age_category)) &&
      (skip('target_category') || matchMulti(colFilters.target_category, a.target_category)) &&
      (skip('medical_status') || !colFilters.medical_status?.length || colFilters.medical_status.some(v => v === 'None' ? (!a.medical_status || a.medical_status === 'None') : a.medical_status === v)) &&
      (skip('coachName') || !colFilters.coachName?.length || colFilters.coachName.some(v => v === 'Blank' ? !a.coach_id : coaches.find(c => c.id === a.coach_id)?.name === v)) &&
      (skip('documents') || !colFilters.documents?.length || colFilters.documents.some(v => {
        const ds = athleteDocStatus(a.id, documents, a).key
        return v === 'Complete' ? ds === 'complete' : v === 'Missing' ? ds === 'missing' : v === 'None' ? ds === 'none' : true
      }))
    )
  }

  const filteredList = useMemo(() => {
    return athletes.filter(a => passesAthleteFilters(a, search, null))
  }, [athletes, coaches, documents, search, colFilters, searchableValues])

  // Per-column option counts for the MultiSelectFilter dropdowns — computed
  // from athletes matching every filter EXCEPT the column being opened,
  // updating instantly as any other filter changes since it's derived
  // fresh on every render from the same live filter state.
  function computeOptionCounts(colKey, getFieldValue, matchOption) {
    const base = athletes.filter(a => passesAthleteFilters(a, search, colKey))
    return (value) => base.filter(a => matchOption(getFieldValue(a), value)).length
  }

  // Locale-aware, case-insensitive text compare; empty values always sort
  // last regardless of direction (per spec), by treating '' as "greater".
  function textCompare(av, bv, desc) {
    const a1 = (av ?? '').toString().trim()
    const b1 = (bv ?? '').toString().trim()
    if (!a1 && !b1) return 0
    if (!a1) return 1
    if (!b1) return -1
    return desc ? b1.localeCompare(a1, undefined, { sensitivity: 'base' }) : a1.localeCompare(b1, undefined, { sensitivity: 'base' })
  }
  function dateCompare(av, bv, desc) {
    const at = av ? new Date(av).getTime() : NaN
    const bt = bv ? new Date(bv).getTime() : NaN
    const aValid = !isNaN(at), bValid = !isNaN(bt)
    if (!aValid && !bValid) return 0
    if (!aValid) return 1
    if (!bValid) return -1
    return desc ? bt - at : at - bt
  }
  function numCompare(av, bv, desc) {
    const an = av === null || av === undefined || av === '' ? NaN : Number(av)
    const bn = bv === null || bv === undefined || bv === '' ? NaN : Number(bv)
    const aValid = !isNaN(an), bValid = !isNaN(bn)
    if (!aValid && !bValid) return 0
    if (!aValid) return 1
    if (!bValid) return -1
    return desc ? bn - an : an - bn
  }

  const sortedList = useMemo(() => {
    if (!sort) return filteredList
    const [key, dir] = sort.split(/-(asc|desc)$/).filter(Boolean)
    const desc = dir === 'desc'
    const coachName = a => { const c = coaches.find(co => co.id === a.coach_id); return c ? c.name : '' }
    const docsRank = a => { const ds = athleteDocStatus(a.id, documents, a); return ds.key === 'complete' ? 2 : ds.key === 'missing' ? 1 : 0 }
    const AGE_ORDER = ['Under 5','5 - 9','10 - 14','15 - 19','20 - 24','25 - 29','30 - 34','35 - 39','40 - 44','45 - 49','50 - 54','55 - 59','60 - 64','65+']
    const SPORT_AGE_ORDER = ['براعم (10-8) سنوات','اشبال (13-11) سنة','شبلات (13-11) سنة','ناشئين (17-14) سنة','ناشئات (17-14) سنة','شباب (20-17) سنة','شابات (20-17) سنة','رجال (20) سنة فما فوق','سيدات (20) سنة فما فوق']

    return [...filteredList].sort((a, b) => {
      switch (key) {
        case 'name':                   return textCompare(a.name, b.name, desc)
        case 'name_ar':                return textCompare(a.name_ar, b.name_ar, desc)
        case 'qss_number':             return textCompare(a.qss_number, b.qss_number, desc)
        case 'id_number':              return textCompare(a.id_number, b.id_number, desc)
        case 'career_profile':         return textCompare(a.career_profile, b.career_profile, desc)
        case 'sport_category':         return textCompare(a.sport_category, b.sport_category, desc)
        case 'sport':                  return textCompare(a.sport, b.sport, desc)
        case 'classification':         return textCompare(a.classification, b.classification, desc)
        case 'disability':             return textCompare(a.disability, b.disability, desc)
        case 'statistics_disability':  return textCompare(a.statistics_disability, b.statistics_disability, desc)
        case 'nationality':            return textCompare(a.nationality, b.nationality, desc)
        case 'gender':                 return textCompare(a.gender, b.gender, desc)
        case 'residency_status':       return textCompare(a.residency_status, b.residency_status, desc)
        case 'target_category':        return textCompare(a.target_category, b.target_category, desc)
        case 'dob':                    return dateCompare(a.dob, b.dob, desc)
        case 'age': {
          const ai = calcAge(a.dob) ?? -1, bi = calcAge(b.dob) ?? -1
          return desc ? bi - ai : ai - bi
        }
        case 'coach_id':                return textCompare(coachName(a), coachName(b), desc)
        // Status sort uses effectiveStatus(), matching display/filter logic.
        case 'status':                 return textCompare(effectiveStatus(a), effectiveStatus(b), desc)
        case 'medical_status':         return textCompare(a.medical_status, b.medical_status, desc)
        case 'phone':                  return textCompare(a.phone, b.phone, desc)
        case 'email':                  return textCompare(a.email, b.email, desc)
        case 'join_date':              return dateCompare(a.join_date, b.join_date, desc)
        case 'passport_number':        return textCompare(a.passport_number, b.passport_number, desc)
        case 'passport_expiry':        return dateCompare(a.passport_expiry, b.passport_expiry, desc)
        case 'id_expiry':              return dateCompare(a.id_expiry, b.id_expiry, desc)
        case 'medals':                 return numCompare((a.medals_gold||0)+(a.medals_silver||0)+(a.medals_bronze||0), (b.medals_gold||0)+(b.medals_silver||0)+(b.medals_bronze||0), desc)
        case 'documents':              return numCompare(docsRank(a), docsRank(b), desc)
        case 'missing_documents':      return numCompare(athleteDocStatus(a.id, documents, a).missing, athleteDocStatus(b.id, documents, b).missing, desc)
        case 'age_category': {
          const ai = AGE_ORDER.indexOf(a.age_category ?? ''), bi = AGE_ORDER.indexOf(b.age_category ?? '')
          if (ai === -1 && bi === -1) return 0
          if (ai === -1) return 1
          if (bi === -1) return -1
          return desc ? bi - ai : ai - bi
        }
        case 'sport_age_category': {
          const ai = SPORT_AGE_ORDER.indexOf(a.sport_age_category ?? ''), bi = SPORT_AGE_ORDER.indexOf(b.sport_age_category ?? '')
          if (ai === -1 && bi === -1) return 0
          if (ai === -1) return 1
          if (bi === -1) return -1
          return desc ? bi - ai : ai - bi
        }
        default: return 0
      }
    })
  }, [filteredList, sort, coaches, documents])

  const list = sortedList

  // Moved here from further down in the file, where they sat AFTER the
  // `if (selected) return (...)` detail-view early return — meaning the
  // list view executed these hooks but the detail view never did,
  // violating the Rules of Hooks (React error #300: hook count/order must
  // be identical on every render of the same component). All hooks must
  // be unconditional, top-level, and reached on every render.
  const [hoveredRowId, setHoveredRowId] = useState(null)
  const headerRowRef = useRef(null)
  const [headerRowHeight, setHeaderRowHeight] = useState(0)
  useLayoutEffect(() => {
    if (headerRowRef.current) setHeaderRowHeight(headerRowRef.current.offsetHeight)
  })

  async function handleSave(formData, sportSync) {
    const isEdit = !!formData.id
    if (isEdit) {
      const existing = athletes.find(a => a.id === formData.id)
      if (existing && existing.status !== formData.status && existing.person_id) {
        const [aRes, cRes, eRes, rRes] = await Promise.all([
          supabase.from('athletes').select('id, is_historical').eq('person_id', existing.person_id),
          supabase.from('coaches').select('id, is_historical').eq('person_id', existing.person_id),
          supabase.from('employees').select('id, is_historical').eq('person_id', existing.person_id),
          supabase.from('referees').select('id, is_historical').eq('person_id', existing.person_id),
        ])
        const linkedRoles = []
        ;(aRes.data||[]).forEach(x => linkedRoles.push({ type:'athlete', id:x.id, is_historical: !!x.is_historical }))
        ;(cRes.data||[]).forEach(x => linkedRoles.push({ type:'coach', id:x.id, is_historical: !!x.is_historical }))
        ;(eRes.data||[]).forEach(x => linkedRoles.push({ type:'employee', id:x.id, is_historical: !!x.is_historical }))
        ;(rRes.data||[]).forEach(x => linkedRoles.push({ type:'referee', id:x.id, is_historical: !!x.is_historical }))
        if (linkedRoles.length > 1) {
          setPendingStatusSave({ formData, sportSync, roles: linkedRoles })
          return
        }
      }
    }
    await commitSaveAthlete(formData, sportSync)
  }

  async function applyStatusToRolesAthlete(selectedTypes, pending) {
    const { formData, sportSync, roles } = pending
    if (selectedTypes.includes('athlete')) {
      await commitSaveAthlete(formData, sportSync)
    }
    const DATE_STATUSES_SCOPE = ['On Leave', 'In Competition', 'In Training Camp']
    // Retired is now a valid, shared status across Athlete, Employee, and
    // Coach — it must pass through unchanged. Only the genuinely
    // athlete-specific statuses (Injured, Under Medical Review, Suspended),
    // which have no equivalent concept for Coach/Employee, map down to
    // Inactive when cross-applied.
    const ATHLETE_ONLY_NO_EQUIVALENT = ['Injured', 'Under Medical Review', 'Suspended']
    const sanitizedStatus = ATHLETE_ONLY_NO_EQUIVALENT.includes(formData.status) ? 'Inactive' : formData.status
    const sanitizedIsDated = DATE_STATUSES_SCOPE.includes(sanitizedStatus)
    const statusFieldsForOtherRoles = {
      status: sanitizedStatus,
      status_start: sanitizedIsDated ? (formData.statusStart||null) : null,
      status_end: sanitizedIsDated ? (formData.statusEnd||null) : null,
    }
    for (const type of selectedTypes) {
      if (type === 'athlete' || type === 'referee') continue
      const role = roles.find(r => r.type === type)
      if (!role) continue
      await supabase.from(type === 'coach' ? 'coaches' : 'employees').update(statusFieldsForOtherRoles).eq('id', role.id)
    }
    setPendingStatusSave(null)
    await onRefresh()
  }

  async function commitSaveAthlete(formData, sportSync) {
    const isEdit = !!formData.id
    // Rule 4: temporary status dates only make sense alongside a dated
    // status (On Leave / In Competition / In Training Camp). If the person
    // was moved to any other status (most commonly back to Active), clear
    // status_start/status_end here regardless of whatever stale values the
    // form still happens to be holding — this is the one place status
    // actually gets written, so it's the authoritative guard against stale
    // dates lingering in the database.
    const DATE_STATUSES = ['On Leave', 'In Competition', 'In Training Camp']
    const isDatedStatus = DATE_STATUSES.includes(formData.status)
    const payload = {
      name: formData.name, name_ar: formData.nameAr, dob: formData.dob || null,
      gender: formData.gender, nationality: formData.nationality,
      sport_category: formData.sportCategory || null,
      sport: formData.sport, classification: formData.classification,
      disability: formData.disability, statistics_disability: formData.statistics_disability || null, coach_id: formData.coachId || null,
      status: formData.status,
      status_start: isDatedStatus ? (formData.statusStart||null) : null,
      status_end:   isDatedStatus ? (formData.statusEnd||null)   : null,
      phone: formData.phone, email: formData.email,
      join_date: formData.joinDate || null,
      medical_status: formData.medicalStatus || null,
      career_profile: formData.careerProfile || null,
      club: formData.club || null,
      designation: formData.designation || null,
      residency_status: formData.residencyStatus || null,
      target_category: formData.targetCategory || null,
      qss_number: formData.qssNumber || null,
      passport_number: formData.passportNumber || null,
      passport_expiry: formData.passportExpiry || null,
      id_number: formData.idNumber || null,
      id_expiry: formData.idExpiry || null,
    }
    if (!payload.name) { toast(lang==='ar' ? 'الاسم مطلوب' : 'Name is required', 'error'); return }
    const priorRecord = isEdit ? athletes.find(a => a.id === formData.id) : null
    let athleteId = formData.id
    const { data: savedRow, error } = isEdit
      ? await supabase.from('athletes').update(payload).eq('id', formData.id).select('id').single()
      : await supabase.from('athletes').insert(payload).select('id').single()
    if (error) { toast(error.message, 'error'); return }
    athleteId = savedRow?.id || athleteId

    // Sync athlete_sports (multi-sport/coach assignments) to match exactly
    // what was edited in the form — athlete_sports is the canonical
    // source of truth for what sport(s) an athlete is assigned to.
    if (sportSync && athleteId) {
      if (sportSync.delete?.length) {
        const { error: delErr } = await supabase.from('athlete_sports').delete().in('id', sportSync.delete)
        if (delErr) console.error('athlete_sports delete failed', delErr)
      }
      if (sportSync.update?.length) {
        const results = await Promise.all(sportSync.update.map(r =>
          supabase.from('athlete_sports').update({ coach_id: r.coachId || null }).eq('id', r.rowId)
        ))
        results.forEach(r => { if (r.error) console.error('athlete_sports update failed', r.error) })
      }
      if (sportSync.insert?.length) {
        const { error: insErr } = await supabase.from('athlete_sports').insert(
          sportSync.insert.map(r => ({ athlete_id: athleteId, sport_id: r.sportId, coach_id: r.coachId || null }))
        )
        if (insErr) console.error('athlete_sports insert failed', insErr)
      }
    }

    // The legacy scalar athletes.sport/sport_category/coach_id columns are
    // no longer independently editable anywhere in this form — they're
    // kept only as a derived, DISPLAY-ONLY mirror of one representative
    // athlete_sports row, for the handful of places that still read them
    // directly as a fallback (display when the caller doesn't consult
    // athlete_sports itself, exports, filters). This mirror is purely a
    // read/display convenience — it NEVER writes or invents an is_primary
    // designation in the database. `is_primary` stays fully optional: an
    // athlete can have several sports and no primary at all, and this
    // step never changes that. When one row IS already flagged primary,
    // the mirror follows it; otherwise it deterministically picks the
    // earliest-created row for display purposes only (same ordering the
    // rest of the app already uses when no primary is set), without
    // touching is_primary on any row.
    if (athleteId) {
      const { data: currentRows } = await supabase.from('athlete_sports')
        .select('id, sport_id, coach_id, is_primary, sports(name, category)')
        .eq('athlete_id', athleteId)
        .order('id', { ascending: true })
      const rows = currentRows || []
      const displayRow = rows.find(r => r.is_primary) || rows[0] || null
      await supabase.from('athletes').update({
        sport: displayRow?.sports?.name || null,
        sport_category: displayRow?.sports?.category || null,
        coach_id: displayRow?.coach_id || null,
      }).eq('id', athleteId)
      await refreshAthleteSportsByAthlete()
    }
    // Resolution rule: once an expiry date is actually changed (renewed or
    // corrected), any previously sent expiry reminders for that specific
    // document no longer reflect reality — clear them. The next reminder
    // check will naturally create a fresh one later if the new date is
    // itself approaching/past expiry.
    if (isEdit && priorRecord) {
      // dedup_key is always in a stable, language-independent format
      // ("document-warning-60/30-{id}-{docType}-{expiryDate}" or
      // "document-expired-{id}-{docType}-{cycle}-{expiryDate}"), unlike
      // title text which varies by language — matching on dedup_key
      // precisely targets only the relevant document's reminders, and also
      // clears any leftover key from the old pre-update reminder scheme.
      if (priorRecord.passport_expiry !== payload.passport_expiry) {
        await supabase.from('notifications').delete().eq('related_entity_type', 'athlete').eq('related_entity_id', String(formData.id))
          .or(`dedup_key.like.document-warning-60-${formData.id}-passport-%,dedup_key.like.document-warning-30-${formData.id}-passport-%,dedup_key.like.document-expired-${formData.id}-passport-%,dedup_key.like.passport-expiry-%`)
      }
      if (priorRecord.id_expiry !== payload.id_expiry) {
        await supabase.from('notifications').delete().eq('related_entity_type', 'athlete').eq('related_entity_id', String(formData.id))
          .or(`dedup_key.like.document-warning-60-${formData.id}-id-%,dedup_key.like.document-warning-30-${formData.id}-id-%,dedup_key.like.document-expired-${formData.id}-id-%,dedup_key.like.id-expiry-%`)
      }
    }
    toast(isEdit ? `${payload.name} updated` : `${payload.name} added`)
    if (isTrustedAdmin(profile)) {
      logAdminActivity({
        actor: profile, action: isEdit ? 'updated' : 'created',
        entityType: 'athlete', entityId: athleteId || null, entityLabel: payload.name,
        module: 'athletes',
      })
    }
    setForm(null); await onRefresh()
    if (isEdit) setSelected(athleteId)
  }

  async function handleDelete(id, name) {
    const { error } = await supabase.from('athletes').delete().eq('id', id)
    if (error) { toast(error.message, 'error'); return }
    toast(`${name} deleted`)
    if (isTrustedAdmin(profile)) {
      logAdminActivity({ actor: profile, action: 'deleted', entityType: 'athlete', entityId: id, entityLabel: name, module: 'athletes' })
    }
    setSelected(null); setConfirm(null); onRefresh()
  }

  async function handlePhotoUpload(athleteId, file) {
    if (!file) return
    if (!file.type.startsWith('image/')) { toast(lang==='ar' ? 'يرجى اختيار ملف صورة' : 'Please select an image file', 'error'); return }
    if (file.size > 5 * 1024 * 1024) { toast(lang==='ar' ? 'يجب أن يكون حجم الصورة أقل من 5 ميجابايت' : 'Image must be under 5MB', 'error'); return }
    setUploading(true)
    try {
      const ext  = file.name.split('.').pop().toLowerCase()
      const path = `${athleteId}.${ext}`
      // Remove any existing photos first
      await supabase.storage.from('athlete-photos').remove([
        `${athleteId}.jpg`, `${athleteId}.jpeg`, `${athleteId}.png`, `${athleteId}.webp`
      ])
      const { error: upErr } = await supabase.storage.from('athlete-photos').upload(path, file)
      if (upErr) throw upErr
      const { data } = supabase.storage.from('athlete-photos').getPublicUrl(path)
      const photoUrl = data.publicUrl + '?t=' + Date.now()
      const { error: dbErr } = await supabase.from('athletes').update({ photo_url: photoUrl }).eq('id', athleteId)
      if (dbErr) throw dbErr
      toast(lang==='ar' ? 'تم تحديث الصورة!' : 'Photo updated!'); await onRefresh()
    } catch (err) { toast(err.message || 'Upload failed', 'error') }
    finally { setUploading(false) }
  }

  async function handlePhotoRemove(athleteId) {
    const { error } = await supabase.from('athletes').update({ photo_url: null }).eq('id', athleteId)
    if (error) { toast(error.message, 'error'); return }
    toast(lang==='ar' ? 'تمت إزالة الصورة' : 'Photo removed'); await onRefresh()
  }

  async function handleDocUpload(athleteId, file) {
    if (!file) return
    if (!docType) { toast(lang==='ar' ? 'يرجى اختيار نوع المستند أولاً' : 'Select a document type first', 'error'); return }
    if (file.size > 20 * 1024 * 1024) { toast(lang==='ar' ? 'يجب أن يكون حجم الملف أقل من 20 ميجابايت' : 'File must be under 20MB', 'error'); return }
    const athlete = athletes.find(a => a.id === athleteId)
    const isSharedType = SHARED_TYPES.includes(docType)
    if (isSharedType && !athlete?.person_id) {
      toast(lang==='ar' ? 'لا يوجد سجل شخصي مرتبط بهذا الرياضي بعد' : 'This athlete has no linked person record yet', 'error'); return
    }
    setDocUploading(true)
    try {
      const ext  = file.name.split('.').pop()
      const path = `${athleteId}/${Date.now()}.${ext}`
      const { error: upErr } = await supabase.storage.from('athlete-documents').upload(path, file)
      if (upErr) throw upErr
      const { data } = supabase.storage.from('athlete-documents').getPublicUrl(path)

      if (isSharedType) {
        // Photo / Original Passport / Qatar ID go to person_shared_documents.
        // Multiple documents of the same type are allowed (the Replace/Add
        // Another prompt in requestDocUpload() is what decides whether an
        // existing one gets removed first) — this insert always adds a new
        // row. .select().single() gets the real DB-assigned id back so the
        // local optimistic append has a genuine id immediately (not
        // undefined) — without it, this row's own Preview/Download/Delete
        // buttons and its React key would be broken until the next full
        // refetch.
        const { data: inserted, error: dbErr } = await supabase.from('person_shared_documents').insert({
          person_id: athlete.person_id, name: file.name, type: docType,
          file_url: data.publicUrl, file_path: path, file_size: file.size,
        }).select().single()
        if (dbErr) throw dbErr
        setSharedDocs(prev => [...prev, inserted])
      } else {
        const { error: dbErr } = await supabase.from('athlete_documents').insert({
          athlete_id: athleteId, name: file.name, type: docType,
          file_url: data.publicUrl, file_path: path, file_size: file.size,
        })
        if (dbErr) throw dbErr
      }
      toast(`${docType} uploaded!`)
      if (isTrustedAdmin(profile)) {
        const athleteName = athlete?.name || String(athleteId)
        logAdminActivity({ actor: profile, action: 'created', entityType: 'document', entityId: athleteId, entityLabel: `${docType} for ${athleteName}`, module: 'athletes' })
      }
      await onRefresh()
    } catch (err) { toast(err.message || 'Upload failed', 'error') }
    finally { setDocUploading(false); setDocType(''); if (docInput.current) docInput.current.value = '' }
  }

  // Gate in front of handleDocUpload — if this type already has one or
  // more documents, ask Replace existing / Add another / Cancel instead of
  // uploading immediately. `docsByType` is passed in from the render site
  // (the same grouped-by-type structure the Documents list itself renders
  // from, built via mergeDocuments) rather than recomputed separately
  // here, so the duplicate check can never drift out of sync with what's
  // actually shown on screen — this applies uniformly to every document
  // type, shared or role-specific, with no special-casing.
  function requestDocUpload(athleteId, file, docsByType) {
    if (!file) return
    if (!docType) { toast(lang==='ar' ? 'يرجى اختيار نوع المستند أولاً' : 'Select a document type first', 'error'); return }
    const normType = normalizeType(docType)
    const existing = docsByType?.[normType] || []
    if (existing.length > 0) {
      setUploadChoice({ athleteId, file, type: docType, existing })
    } else {
      handleDocUpload(athleteId, file)
    }
  }

  async function resolveUploadChoice(action) {
    const choice = uploadChoice
    setUploadChoice(null)
    if (!choice) return
    if (action === 'cancel') { if (docInput.current) docInput.current.value = ''; return }
    if (action === 'replace') {
      // Remove every existing document of this type (DB row first, then
      // its Storage object, same safe order as a normal delete) before the
      // new one is uploaded, rather than leaving old + new side by side.
      for (const doc of choice.existing) {
        if (doc._source === 'shared') {
          await supabase.from('person_shared_documents').delete().eq('id', doc.id)
        } else {
          await supabase.from('athlete_documents').delete().eq('id', doc.id)
        }
        if (doc.file_path) {
          const { error: storageErr } = await supabase.storage.from('athlete-documents').remove([doc.file_path])
          if (storageErr) console.error('Document row deleted, but removing the Storage file failed:', storageErr)
        }
      }
      const replacedIds = new Set(choice.existing.filter(d => d._source === 'shared').map(d => d.id))
      if (replacedIds.size) setSharedDocs(prev => prev.filter(d => !replacedIds.has(d.id)))
    }
    await handleDocUpload(choice.athleteId, choice.file)
  }

  async function handleDocDelete(doc) {
    // DB row is the source of truth for "does this document exist" — delete
    // it first and bail out on failure before touching Storage at all, so a
    // failed DB delete never leaves an orphaned/broken state. If the DB
    // delete succeeds, the Storage object removal is best-effort: worst
    // case is an unreferenced file left in Storage (harmless, cleanable
    // later), never a DB row pointing at a file that's already gone.
    if (doc._source === 'shared') {
      // Deletes by primary key id — never by (person_id, type, name), which
      // would match every document of that type sharing the same filename
      // (a very common case: repeated scans named e.g. "passport.pdf") and
      // silently remove more than the one the person clicked delete on.
      const { error } = await supabase.from('person_shared_documents').delete().eq('id', doc.id)
      if (error) { toast(error.message, 'error'); return }
      setSharedDocs(prev => prev.filter(d => d.id !== doc.id))
    } else {
      const { error } = await supabase.from('athlete_documents').delete().eq('id', doc.id)
      if (error) { toast(error.message, 'error'); return }
    }
    if (doc.file_path) {
      const { error: storageErr } = await supabase.storage.from('athlete-documents').remove([doc.file_path])
      if (storageErr) console.error('Document row deleted, but removing the Storage file failed:', storageErr)
    }
    toast(lang==='ar' ? 'تم حذف المستند' : 'Document deleted')
    if (isTrustedAdmin(profile)) {
      const athleteId = doc.athlete_id || selected
      const athleteName = athletes.find(a => a.id === athleteId)?.name || String(athleteId)
      logAdminActivity({ actor: profile, action: 'deleted', entityType: 'document', entityId: athleteId, entityLabel: `${doc.type || 'document'} for ${athleteName}`, module: 'athletes' })
    }
    setDocConfirm(null); await onRefresh()
  }

  async function saveNotes(athleteId) {
    setSavingNotes(true)
    const { error } = await supabase.from('athletes').update({ notes }).eq('id', athleteId)
    if (error) { toast(error.message, 'error') }
    else { toast(lang==='ar' ? 'تم حفظ الملاحظات' : 'Notes saved'); setNotesChanged(false); setNotesSavedAt(Date.now()); await onRefresh() }
    setSavingNotes(false)
  }

  // ── PDF EXPORT ──
  function exportAthleteProfilePDF(a, coach, myResults, myDocs, myEvents) {
    const age = calcAge(a.dob)
    const yearsActive = calcYearsActive(a.join_date)
    const bests = getPersonalBests(myResults)
    const isAr = lang === 'ar'
    const dir = isAr ? 'rtl' : 'ltr'

    const STATUS_AR = {'Active':'نشط','Inactive':'غير نشط','On Leave':'في إجازة','In Competition':'في منافسة','In Training Camp':'في معسكر تدريبي','Injured':'مصاب','Under Medical Review':'تحت المراجعة الطبية','Suspended':'موقوف','Retired':'متقاعد'}
    const DIS_AR = {'Visual Impairment':'إعاقة بصرية','Hearing Impairment':'إعاقة سمعية','Physical Impairment':'إعاقة جسدية','Intellectual Disability':'إعاقة ذهنية','Spinal Cord Injury':'إصابة الحبل الشوكي','Cerebral Palsy':'شلل دماغي','Amputation':'بتر','Down Syndrome':'متلازمة داون','Autism':'التوحد','Multiple Disabilities':'إعاقات متعددة'}
    const COUNTRY_AR = {'Qatar':'قطر','Egypt':'مصر','Algeria':'الجزائر','Morocco':'المغرب','Jordan':'الأردن','Saudi Arabia':'المملكة العربية السعودية','UAE':'الإمارات','Iraq':'العراق','Syria':'سوريا','Yemen':'اليمن','Somalia':'الصومال','Sudan':'السودان','Libya':'ليبيا','Tunisia':'تونس','Pakistan':'باكستان','India':'الهند','Iran':'إيران','Turkey':'تركيا','Azerbaijan':'أذربيجان','Ireland':'أيرلندا','France':'فرنسا','Spain':'إسبانيا','Germany':'ألمانيا','UK':'المملكة المتحدة','USA':'الولايات المتحدة'}
    const MEDAL_AR = {'gold':'ذهب','silver':'فضة','bronze':'برونز'}
    const DESIG_AR = {'Player':'لاعب','Female Player':'لاعبة','Coach':'مدرب','Female Coach':'مدربة','Referee':'حكم','Admin Staff':'جهاز إداري'}
    const RESID_AR = {'Qatari Male':'قطري','Qatari Female':'قطرية','Resident Male':'مقيم','Resident Female':'مقيمة','Professional Male':'محترف','Professional Female':'محترفة','Born in Qatar':'مواليد قطر','Qatari Mother':'أم قطرية'}

    const t = (en, arObj, val) => val ? (isAr ? (arObj[val] || (COUNTRY_AR[val]) || val) : val) : '—'
    const L = (en, ar) => isAr ? ar : en
    const field = (k, v) => {
      const clean = (v === null || v === undefined || v === 'null' || v === 'undefined' || v === '') ? null : v
      return clean ? `<div class="field"><span class="k">${k}</span><span class="v">${clean}</span></div>` : ''
    }
    const expiredLabel = isAr ? '⚠ منتهية' : '⚠ EXPIRED'

    const html = `<!DOCTYPE html>
<html dir="${dir}" lang="${isAr?'ar':'en'}"><head><meta charset="UTF-8"/>
<style>
  * { box-sizing: border-box; margin: 0; padding: 0; }
  body { font-family: Arial, sans-serif; color: #1a1d23; padding: 32px; font-size: 13px; direction: ${dir}; }
  .header { display: flex; align-items: center; gap: 20px; margin-bottom: 24px; padding-bottom: 20px; border-bottom: 3px solid #0085C7; }
  .dot { width: 14px; height: 14px; border-radius: 50%; }
  .header-text h1 { font-size: 20px; font-weight: 700; color: #0a1628; }
  .header-text p { font-size: 12px; color: #9aa3b2; margin-top: 2px; }
  .profile-header { display: flex; gap: 20px; margin-bottom: 24px; }
  .photo { width: 80px; height: 80px; border-radius: 50%; background: #0085C7; display: flex; align-items: center; justify-content: center; color: #fff; font-size: 28px; font-weight: 700; flex-shrink: 0; overflow: hidden; }
  .photo img { width: 100%; height: 100%; object-fit: cover; }
  .profile-info h2 { font-size: 22px; font-weight: 700; }
  .profile-info .sub { font-size: 13px; color: #5a6272; margin-top: 3px; }
  .badges { display: flex; gap: 6px; margin-top: 8px; flex-wrap: wrap; }
  .badge { padding: 3px 10px; border-radius: 20px; font-size: 11px; font-weight: 600; }
  .badge-blue { background: #e8f3fb; color: #1565a0; }
  .badge-green { background: #e6f4ee; color: #0d6e42; }
  .badge-gray { background: #f0f1f3; color: #555e70; }
  .section { margin-bottom: 20px; }
  .section-title { font-size: 11px; font-weight: 700; color: #9aa3b2; text-transform: uppercase; letter-spacing: .06em; margin-bottom: 10px; padding-bottom: 6px; border-bottom: 1px solid #e2e5ea; }
  .grid-2 { display: grid; grid-template-columns: 1fr 1fr; gap: 6px 20px; }
  .field { display: flex; justify-content: space-between; padding: 6px 0; border-bottom: 1px solid #f0f1f3; font-size: 12px; }
  .field .k { color: #5a6272; }
  .field .v { font-weight: 600; text-align: ${isAr?'left':'right'}; }
  .medal-row { display: flex; gap: 24px; }
  .medal-item { text-align: center; }
  .medal-num { font-size: 24px; font-weight: 700; }
  .result-row { display: flex; gap: 10px; align-items: center; padding: 6px 0; border-bottom: 1px solid #f0f1f3; font-size: 12px; }
  .doc-row { padding: 6px 0; border-bottom: 1px solid #f0f1f3; font-size: 12px; }
  .footer { margin-top: 32px; padding-top: 12px; border-top: 1px solid #e2e5ea; font-size: 10px; color: #9aa3b2; text-align: center; }
  @media print { body { padding: 16px; } }
</style></head><body>
<div class="no-print" style="position:fixed;top:16px;left:16px;z-index:999">
  <button onclick="if(window.opener||window.history.length<=1){window.close()}else{history.back()}"
    style="display:flex;align-items:center;gap:6px;padding:9px 18px;background:#0a1628;color:#fff;border:none;border-radius:10px;font-size:14px;cursor:pointer;font-family:Arial;box-shadow:0 2px 12px rgba(0,0,0,.3)">
    &#8592; Back
  </button>
</div>

<div class="header">
  <div class="header-logo" style="display:flex;gap:5px">
    <div class="dot" style="background:#EE334E"></div>
    <div class="dot" style="background:#0085C7"></div>
    <div class="dot" style="background:#009F6B"></div>
  </div>
  <div class="header-text">
    <h1>${isAr ? 'الاتحاد القطري لذوي الاحتياجات الخاصة' : 'Qatar Paralympic Committee'}</h1>
    <p>${isAr ? `ملف الرياضي الرسمي · تم الإنشاء ${new Date().toLocaleDateString('ar-QA')}` : `Official Athlete Profile · Generated ${new Date().toLocaleDateString()}`}</p>
  </div>
</div>

<div class="profile-header">
  <div class="photo">${a.photo_url ? `<img src="${a.photo_url}" />` : initials(a.name)}</div>
  <div class="profile-info">
    <h2>${isAr && a.name_ar ? a.name_ar : a.name}</h2>
    <p class="sub">${isAr && a.name_ar ? a.name : (a.name_ar || '')}</p>
    <div class="badges">
      ${a.sport ? `<span class="badge badge-blue">${sportLabel(a.sport, a.sport_category, isAr)}</span>` : `<span class="badge badge-gray">${L('No Sport Assigned','لم يتم تحديد الرياضة')}</span>`}
      ${a.classification ? `<span class="badge badge-blue">${a.classification}</span>` : ''}
      <span class="badge badge-${(()=>{const es=effectiveStatus(a);return es==='Active'?'green':es==='Inactive'?'gray':es==='Retired'||es==='Suspended'?'red':es==='Injured'||es==='Under Medical Review'?'red':'amber'})()}">"${isAr ? (STATUS_AR[effectiveStatus(a)]||effectiveStatus(a)||L('Unknown','غير محدد')) : (effectiveStatus(a)||'Unknown')}</span>
    </div>
    <p style="margin-top:8px;color:#9aa3b2;font-size:11px">
      ${age ? (isAr ? `${age} ${L('years old','سنة')}` : `Age ${age}`) : ''}
      ${age && yearsActive ? ' · ' : ''}
      ${yearsActive ? (isAr ? `${yearsActive} ${L('years with QPC','سنوات مع QPC')}` : `${yearsActive} years with QPC`) : ''}
    </p>
  </div>
</div>

<div class="section">
  <div class="section-title">${L('Personal Information','المعلومات الشخصية')}</div>
  <div class="grid-2">
    ${field(L('Date of birth','تاريخ الميلاد'), a.dob)}
    ${field(L('Age','العمر'), calcAge(a.dob))}
    ${field(L('Gender','الجنس'), a.gender ? (isAr ? (a.gender==='Male'?'ذكر':'أنثى') : a.gender) : null)}
    ${field(L('Nationality','الجنسية'), isAr ? (COUNTRY_AR[a.nationality]||a.nationality) : a.nationality)}
    ${field(L('Phone','الهاتف'), a.phone)}
    ${field(L('Email','البريد الإلكتروني'), a.email)}
    ${field(L('Joined QPC','تاريخ الانضمام'), a.join_date)}
    ${field(L('Age category','الفئة العمرية'), a.age_category)}
    ${field(L('Sport age category','الفئة العمرية الرياضية'), a.sport_age_category)}
    ${field(L('QSS Number','رقم QSS'), a.qss_number)}
  </div>
</div>

<div class="section">
  <div class="section-title">${L('Sport & Classification','الرياضة والتصنيف')}</div>
  <div class="grid-2">
    ${field(L('Sport','الرياضة'), a.sport ? sportLabel(a.sport, a.sport_category, isAr) : '')}
    ${field(L('Classification','التصنيف'), a.classification)}
    ${field(L('Disability type','نوع الإعاقة'), isAr ? (DIS_AR[a.disability]||a.disability) : a.disability)}
    ${field(L('Head coach','المدرب الرئيسي'), coach ? (isAr && coach.name_ar ? coach.name_ar : coach.name) : L('Unassigned','غير معين'))}
    ${field(L('Medical status','الحالة الطبية'), a.medical_status)}
    ${field(L('Career profile #','رقم المسار'), a.career_profile)}
  </div>
</div>

<div class="section">
  <div class="section-title">${L('Club & Role','النادي والدور')}</div>
  <div class="grid-2">
    ${field(L('Club','النادي'), a.club)}
    ${field(L('Designation','الوظيفة'), isAr ? (DESIG_AR[a.designation]||a.designation) : a.designation)}
    ${field(L('Residency status','الصفة'), isAr ? (RESID_AR[a.residency_status]||a.residency_status) : a.residency_status)}
    ${field('الفئات المستهدفة', a.target_category ? targetCategoryLabel(a.target_category, isAr ? 'ar' : 'en') : '')}
  </div>
</div>

${(a.passport_number || a.id_number || a.passport_expiry || a.id_expiry) ? `<div class="section">
  <div class="section-title">${L('Passport & ID','الجواز والهوية')}</div>
  <div class="grid-2">
    ${field(L('Passport number','رقم الجواز'), a.passport_number)}
    ${a.passport_expiry ? `<div class="field"><span class="k">${L('Passport expiry','انتهاء الجواز')}</span><span class="v" style="${new Date(a.passport_expiry)<new Date()?'color:#dc2626':''}">${a.passport_expiry}${new Date(a.passport_expiry)<new Date()?' '+expiredLabel:''}</span></div>` : ''}
    ${field(L('Qatar ID number','الرقم الشخصي'), a.id_number)}
    ${a.id_expiry ? `<div class="field"><span class="k">${L('ID expiry','انتهاء الهوية')}</span><span class="v" style="${new Date(a.id_expiry)<new Date()?'color:#dc2626':''}">${a.id_expiry}${new Date(a.id_expiry)<new Date()?' '+expiredLabel:''}</span></div>` : ''}
  </div>
</div>` : ''}





<div class="section">
  <div class="section-title">${L('Medals','الميداليات')}</div>
  <div class="medal-row">
    <div class="medal-item"><div class="medal-num" style="color:#f1c40f">${a.medals_gold||0}</div><div style="font-size:11px;color:#9aa3b2">${L('Gold','ذهب')}</div></div>
    <div class="medal-item"><div class="medal-num" style="color:#aaa">${a.medals_silver||0}</div><div style="font-size:11px;color:#9aa3b2">${L('Silver','فضة')}</div></div>
    <div class="medal-item"><div class="medal-num" style="color:#cd7f32">${a.medals_bronze||0}</div><div style="font-size:11px;color:#9aa3b2">${L('Bronze','برونز')}</div></div>
  </div>
</div>

${myResults.length > 0 ? `<div class="section">
  <div class="section-title">${L('Competition Results','سجل النتائج')}</div>
  ${myResults.map(r => `<div class="result-row">
    <span style="font-size:18px">${r.medal==='gold'?'🥇':r.medal==='silver'?'🥈':'🥉'}</span>
    <div style="flex:1"><div style="font-weight:500">${r.event_name}</div><div style="color:#9aa3b2">${r.discipline||''}</div></div>
    <span style="font-weight:600;color:#0085C7">${r.result||''}</span>
    <span style="color:#9aa3b2">${r.date||''}</span>
  </div>`).join('')}
</div>` : ''}

${myEvents.length > 0 ? `<div class="section">
  <div class="section-title">${L('Competition History','سجل المنافسات')}</div>
  ${myEvents.map(ev => `<div class="doc-row">
    <span style="font-weight:500">${ev.name}</span>
    <span style="color:#9aa3b2;margin-${isAr?'right':'left'}:10px">${ev.start_date||''}</span>
  </div>`).join('')}
</div>` : ''}

${myDocs.length > 0 ? `<div class="section">
  <div class="section-title">${L('Documents','الوثائق')}</div>
  ${myDocs.map(d => `<div class="doc-row"><span style="font-weight:500">${d.type}</span> — <span style="color:#9aa3b2">${d.name}</span></div>`).join('')}
</div>` : ''}

<div class="footer">${isAr ? 'الاتحاد القطري لذوي الاحتياجات الخاصة · سري · ' : 'Qatar Paralympic Committee · Confidential · '}${new Date().getFullYear()}</div>
</body></html>`

    const win = window.open('', '_blank')
    win.document.write(html)
    win.document.close()
    setTimeout(() => win.print(), 500)
  }

  // ── DETAIL VIEW ──
  if (selected) {
    const a = athletes.find(x => String(x.id) === String(selected))
    if (!a) { setSelected(null); return null }
    const coach      = coaches.find(c => c.id === a.coach_id)
    const myResults  = (results || []).filter(r => r.athlete_id === a.id)
    const myAthleteDocs = (documents || []).filter(d => d.athlete_id === a.id)
    const myEventIds = (registrations || []).filter(r => r.athlete_id === a.id).map(r => r.event_id)
    const myEvents   = (events || []).filter(e => myEventIds.includes(e.id)).sort((a,b) => new Date(b.start_date) - new Date(a.start_date))

    // Document engine: classify by nationality + sport_category only —
    // Mission Passport presence (not a stored type) is what moves MDF/IPC/
    // SDMS between Required and Not Applicable, checked against whatever is
    // actually on file right now so uploading/deleting it updates the rules
    // live, not against some cached prior state.
    const athleteType = classifyAthleteType(a)
    const hasMissionPassportDoc = myAthleteDocs.some(d => d.type === 'Mission Passport')
    const docRules = getAthleteDocumentRules(athleteType, hasMissionPassportDoc)
    // Every document type stays visible in the dropdown and in the list
    // regardless of Required/Optional/Not Applicable — the engine is used
    // only for completion %/missing chips below, never to filter what can
    // be uploaded or what's shown.
    const myDocs = mergeDocuments(sharedDocs, myAthleteDocs, DOC_TYPES)
    const completion = computeCompletion(myDocs, docRules)
    const docsByType = DOC_TYPES.reduce((acc, t) => { acc[t] = myDocs.filter(d => d.type === t); return acc }, {})
    const bests      = getPersonalBests(myResults)
    const age        = calcAge(a.dob)
    const yearsActive = calcYearsActive(a.join_date)

    return (
      <div>
        {form && (
          <FormModal type="athlete"
            record={form==='edit' ? athleteToFormFields(a) : null}
            coaches={coaches} sportsList={sportsList} onSave={handleSave} onClose={() => setForm(null)} />
        )}
        {confirm && <ConfirmModal title="Delete athlete" message={`Delete ${a.name}? This cannot be undone.`} onConfirm={() => handleDelete(a.id, a.name)} onCancel={() => setConfirm(null)} />}
        {pendingStatusSave && (
          <StatusScopeModal
            roles={pendingStatusSave.roles}
            currentRoleType="athlete"
            lang={lang}
            onConfirm={(types) => applyStatusToRolesAthlete(types, pendingStatusSave)}
            onCancel={() => setPendingStatusSave(null)}
          />
        )}
        {docConfirm && <ConfirmModal title="Delete document" message={`Delete "${docConfirm.name}"?`} onConfirm={() => handleDocDelete(docConfirm)} onCancel={() => setDocConfirm(null)} />}
        {uploadChoice && (
          <div className="modal-overlay" onClick={() => resolveUploadChoice('cancel')}>
            <div className="confirm-box" onClick={e => e.stopPropagation()}>
              <div className="confirm-title">{lang==='ar' ? 'المستند موجود بالفعل' : 'Document already uploaded'}</div>
              <div className="confirm-msg">
                {lang==='ar'
                  ? `${DOC_TYPES_AR[uploadChoice.type]||uploadChoice.type} مرفوع بالفعل. ماذا تريد أن تفعل؟`
                  : `${uploadChoice.type} is already uploaded. What would you like to do?`}
              </div>
              <div className="confirm-btns" style={{ flexDirection:'column' }}>
                <button className="btn btn-blue" style={{ width:'100%' }} onClick={() => resolveUploadChoice('replace')}>
                  {lang==='ar' ? 'استبدال الموجود' : 'Replace existing'}
                </button>
                <button className="btn" style={{ width:'100%', background:'var(--surface2)', color:'var(--text)' }} onClick={() => resolveUploadChoice('add')}>
                  {lang==='ar' ? 'إضافة آخر' : 'Add another'}
                </button>
                <button className="btn-cancel" style={{ width:'100%' }} onClick={() => resolveUploadChoice('cancel')}>
                  {lang==='ar' ? 'إلغاء' : 'Cancel'}
                </button>
              </div>
            </div>
          </div>
        )}
        {medalModal && (
          <div className="modal-overlay" onClick={() => setMedalModal(null)}>
            <div className="modal-box modal-sm" onClick={e => e.stopPropagation()}>
              <div className="modal-header">
                <div className="modal-title">{medalModal.type==='gold'?'🥇':medalModal.type==='silver'?'🥈':'🥉'} {medalModal.label} Medals — {medalModal.athleteName}</div>
                <button className="modal-close" onClick={() => setMedalModal(null)}><i className="ti ti-x" /></button>
              </div>
              <div className="modal-body">
                {medalModal.results.length === 0
                  ? <div className="empty">No {medalModal.label.toLowerCase()} medals recorded yet.</div>
                  : medalModal.results.map(r => (
                    <div key={r.id} style={{ display:'flex', gap:14, alignItems:'flex-start', padding:'14px 0', borderBottom:'1px solid var(--border)' }}>
                      <div style={{ width:44, height:44, borderRadius:'50%', background:medalModal.color+'18', display:'flex', alignItems:'center', justifyContent:'center', fontSize:22, flexShrink:0 }}>
                        {medalModal.type==='gold'?'🥇':medalModal.type==='silver'?'🥈':'🥉'}
                      </div>
                      <div style={{ flex:1 }}>
                        <div style={{ fontSize:14, fontWeight:600, marginBottom:4 }}>{r.discipline}</div>
                        <div style={{ fontSize:12, color:'var(--text2)', marginBottom:8 }}>{r.event_name}</div>
                        <div style={{ display:'flex', gap:8, flexWrap:'wrap' }}>
                          <span className="badge badge-blue">{r.result}</span>
                          <span className="badge badge-gray"><i className="ti ti-calendar" style={{ fontSize:11, verticalAlign:-1, marginRight:3 }} />{r.date}</span>
                          <span className="badge" style={{ background:medalModal.color+'18', color:medalModal.color }}>Position #{r.position}</span>
                        </div>
                      </div>
                    </div>
                  ))
                }
              </div>
            </div>
          </div>
        )}

        <BackButton onClick={() => setSelected(null)} label={tx('actions.back','Back')} />
        <div style={{ display:'flex', gap:10, marginBottom:16, flexWrap:'wrap' }}>
          {canEdit(profile) && <>
            <button className="action-btn action-btn-edit" onClick={() => setForm('edit')}><i className="ti ti-pencil" /> {tx('actions.edit','Edit')}</button>
            <button className="action-btn action-btn-delete" onClick={() => setConfirm(true)}><i className="ti ti-trash" /> {tx('actions.delete','Delete')}</button>
          </>}
          {profile?.role === 'coach' && !isAllAthletesView && (
            <CoachStatusButton athlete={a} lang={lang} onSaved={onRefresh} />
          )}
          <button className="action-btn action-btn-edit" onClick={() => exportAthleteProfilePDF(a, coach, myResults, myDocs, myEvents)}
            style={{ borderColor:'#c0392b', color:'#c0392b' }}
            onMouseEnter={e => { e.currentTarget.style.background='#fdecea' }}
            onMouseLeave={e => { e.currentTarget.style.background='' }}>
            <i className="ti ti-printer" /> {tx('actions.exportPDF','Export PDF')}
          </button>
          <AthleteCardButton athlete={a} />
        </div>

        <div className="detail-grid">
          <div>
            {/* PROFILE CARD */}
            <div className="detail-profile athlete-detail-profile">
              <div className="athlete-photo-wrap" style={{ position:'relative', width:90, height:90, margin:'0 auto 14px' }}>
                {a.photo_url
                  ? <ClickablePhoto photoUrl={a.photo_url} alt={a.name}>
                      <img src={a.photo_url} alt={a.name} style={{ width:90, height:90, borderRadius:'50%', objectFit:'cover', border:'3px solid var(--border)', cursor:'pointer' }} />
                    </ClickablePhoto>
                  : <div style={{ width:90, height:90, borderRadius:'50%', background:avColor(a.id), display:'flex', alignItems:'center', justifyContent:'center', fontSize:28, fontWeight:600, color:'#fff' }}>{initials(a.name)}</div>
                }
                {canEdit(profile) && (
                  <div style={{ position:'absolute', bottom:0, right:0, display:'flex', gap:3 }}>
                    <button onClick={() => photoInput.current.click()} disabled={uploading} title="Upload photo"
                      style={{ width:26, height:26, borderRadius:'50%', background:'#0085C7', border:'2px solid #fff', display:'flex', alignItems:'center', justifyContent:'center', cursor:'pointer', color:'#fff' }}>
                      {uploading ? <div style={{ width:10, height:10, border:'2px solid rgba(255,255,255,.4)', borderTopColor:'#fff', borderRadius:'50%', animation:'spin .7s linear infinite' }} /> : <i className="ti ti-camera" style={{ fontSize:12 }} />}
                    </button>
                    {a.photo_url && (
                      <button onClick={() => handlePhotoRemove(a.id)} title="Remove photo"
                        style={{ width:26, height:26, borderRadius:'50%', background:'#dc2626', border:'2px solid #fff', display:'flex', alignItems:'center', justifyContent:'center', cursor:'pointer', color:'#fff' }}>
                        <i className="ti ti-x" style={{ fontSize:12 }} />
                      </button>
                    )}
                  </div>
                )}
                <input ref={photoInput} type="file" accept="image/*" style={{ display:'none' }} onChange={e => { if(e.target.files[0]) { setCropFile({ athleteId: a.id, file: e.target.files[0] }); e.target.value = '' } }} />
              </div>
              {cropFile && cropFile.athleteId === a.id && (
                <PhotoCropModal file={cropFile.file}
                  onCancel={() => setCropFile(null)}
                  onSave={(blob) => { setCropFile(null); handlePhotoUpload(a.id, blob) }} />
              )}
              <div className="detail-name">{lang==='ar' && a.name_ar ? a.name_ar : a.name}</div>
              {(lang==='ar' && a.name_ar ? a.name : a.name_ar) && <div className="detail-sub">{lang==='ar' && a.name_ar ? a.name : a.name_ar}</div>}
              <div className="detail-badges">
                <Badge label={{'Active':lang==='ar'?'نشط':'Active','On Leave':lang==='ar'?'في إجازة':'On Leave','In Competition':lang==='ar'?'في منافسة':'In Competition','In Training Camp':lang==='ar'?'في معسكر تدريبي':'In Training Camp','Inactive':lang==='ar'?'غير نشط':'Inactive','Injured':lang==='ar'?'مصاب':'Injured','Under Medical Review':lang==='ar'?'تحت المراجعة الطبية':'Under Medical Review','Suspended':lang==='ar'?'موقوف':'Suspended','Retired':lang==='ar'?'متقاعد':'Retired'}[effectiveStatus(a)]||effectiveStatus(a)} />
                {/* Rule 5: once status_end has actually passed, the person
                    has effectively returned to Active and the old dates are
                    stale — don't show them (even though they may still sit
                    in the database until the record is next edited). A
                    future-scheduled leave/camp/competition whose start date
                    hasn't arrived yet is still shown here, since that's
                    useful context, not stale data. */}
                {(a.status_start || a.status_end) && !(a.status_end && new Date(a.status_end) < new Date(new Date().toDateString())) && (
                  <Badge label={[a.status_start, a.status_end].filter(Boolean).join(' → ')} />
                )}
                <span className="badge badge-blue">{a.sport ? sportLabel(a.sport, a.sport_category, lang==='ar') : ''}</span>
              </div>
              <RoleBadges roles={personRolesAthlete} lang={lang} excludeType="athlete" />

              {/* AGE & YEARS ACTIVE */}
              {(age || yearsActive) && (
                <div className="athlete-age-block" style={{ display:'flex', justifyContent:'center', gap:16, margin:'12px 0', padding:'10px', background:'var(--surface2)', borderRadius:10 }}>
                  {age && <div style={{ textAlign:'center' }}>
                    <div style={{ fontSize:20, fontWeight:600, color:'#0085C7' }}>{age}</div>
                    <div style={{ fontSize:10, color:'var(--text3)' }}>{lang==='ar'?'سنة':'years old'}</div>
                  </div>}
                  {age && yearsActive && <div style={{ width:1, background:'var(--border)' }} />}
                  {yearsActive && <div style={{ textAlign:'center' }}>
                    <div style={{ fontSize:16, fontWeight:600, color:'#009F6B' }}>{yearsActive}</div>
                    <div style={{ fontSize:10, color:'var(--text3)' }}>{lang==='ar'?'مع QPC':'with QPC'}</div>
                  </div>}
                </div>
              )}

              <div className="detail-fields">
                {[
                  [tx('profile.dateOfBirth','Date of birth'), formatFriendlyDate(a.dob, lang==='ar')],
                  [tx('profile.gender','Gender'), a.gender ? (lang==='ar' ? (a.gender==='Male'?'ذكر':'أنثى') : a.gender) : null],
                  [tx('profile.nationality','Nationality'), tc(a.nationality)],
                  [tx('profile.phone','Phone'), a.phone],
                  [tx('profile.email','Email'), a.email],
                ].filter(([, v]) => v).map(([k,v]) => (
                  <div key={k} className="detail-row"><span className="dk">{k}</span><span className="dv">{v}</span></div>
                ))}
              </div>
            </div>

            {/* MEDALS */}
            <div className="info-card" style={{ marginTop:12 }}>
              <div className="info-title">{lang==='ar'?'عدد الميداليات':'Medal count'} <span style={{ fontSize:10, fontWeight:400, textTransform:'none', letterSpacing:0 }}>({lang==='ar'?'انقر للتفاصيل':'click to see details'})</span></div>
              <div className="medal-row">
                {[['gold','#f1c40f',lang==='ar'?'ذهب':'Gold'],['silver','#aaa',lang==='ar'?'فضة':'Silver'],['bronze','#cd7f32',lang==='ar'?'برونز':'Bronze']].map(([type,color,label]) => {
                  const count   = a[`medals_${type}`] || 0
                  const typeRes = myResults.filter(r => r.medal === type)
                  return (
                    <div key={type} className="medal-item"
                      style={{ cursor:count>0?'pointer':'default', borderRadius:10, padding:'8px 4px', transition:'background .15s' }}
                      onMouseEnter={e => { if(count>0) e.currentTarget.style.background='#f4f6f9' }}
                      onMouseLeave={e => { e.currentTarget.style.background='' }}
                      onClick={() => { if(count>0) setMedalModal({ athleteName:a.name, type, color, label, results:typeRes }) }}>
                      <div className="medal-num" style={{ color }}>{count}</div>
                      <div className="medal-lbl">{label}</div>
                      {count>0 && <div style={{ fontSize:9, color, marginTop:2, opacity:.8 }}>{lang==='ar'?'عرض ↗':'view ↗'}</div>}
                    </div>
                  )
                })}
              </div>
            </div>
          </div>

          <div style={{ display:'flex', flexDirection:'column', gap:12 }}>
            {/* DOCUMENT STATUS — driven by the engine's completion() over
                only this athlete's actual required set (athlete type +
                live Mission Passport presence), never optional/not-
                applicable types, never double-counting shared docs. */}
            <div className="info-card">
              <div className="info-title" style={{ marginBottom:10 }}>{lang==='ar'?'حالة الوثائق':'Document status'}</div>
              <div style={{ display:'flex', alignItems:'center', gap:14, marginBottom: completion.missingTypes.length > 0 ? 10 : 0 }}>
                <div style={{ fontSize:22, fontWeight:700, color: completion.percent === 100 ? '#009F6B' : completion.percent >= 50 ? '#f59e0b' : '#dc2626' }}>{completion.percent}%</div>
                <div style={{ flex:1 }}>
                  <div style={{ height:8, borderRadius:6, background:'var(--surface2)', overflow:'hidden' }}>
                    <div style={{ height:'100%', width:`${completion.percent}%`, background: completion.percent === 100 ? '#009F6B' : completion.percent >= 50 ? '#f59e0b' : '#dc2626', transition:'width .2s' }} />
                  </div>
                  <div style={{ fontSize:11, color:'var(--text3)', marginTop:4 }}>
                    {completion.uploaded}/{completion.total} {lang==='ar' ? 'مطلوب مرفوع' : 'required uploaded'}
                  </div>
                </div>
              </div>
              {completion.missingTypes.length > 0 && (
                <div style={{ display:'flex', flexWrap:'wrap', gap:6 }}>
                  {completion.missingTypes.map(t => (
                    <span key={t} className="badge" style={{ fontSize:10, background:'#fef2f2', color:'#dc2626' }}>
                      {lang==='ar' ? (DOC_TYPES_AR[t]||t) : t}
                    </span>
                  ))}
                </div>
              )}
            </div>

            {/* ATHLETE OVERVIEW */}
            {(() => {
              const DESIG_AR = {'Player':'لاعب','Female Player':'لاعبة','Coach':'مدرب','Female Coach':'مدربة','Referee':'حكم','Admin Staff':'جهاز إداري','Technical Staff':'جهاز فني','Medical Staff':'جهاز طبي'}
              const statusDates = (a.status_start || a.status_end) && !(a.status_end && new Date(a.status_end) < new Date(new Date().toDateString()))
                ? [a.status_start, a.status_end].filter(Boolean).join(' → ') : null
              const fields = [
                [lang==='ar'?'فئة الرياضة':'Sport category', a.sport_category ? (lang==='ar' ? (SPORT_CATEGORY_NAMES_AR[a.sport_category]||a.sport_category) : a.sport_category) : null],
                [tx('form.sport','Sport'), a.sport ? sportLabel(a.sport, a.sport_category, lang==='ar') : null],
                [tx('form.classification','Classification'), a.classification],
                [tx('form.disability','Disability type'), tDis(a.disability)],
                [lang==='ar'?'الإعاقة الإحصائية':'Statistics disability', tStatDis(a.statistics_disability)],
                [tx('athletes.medicalStatus','Medical Status'), a.medical_status],
                [tx('athletes.careerProfile','Career Profile #'), a.career_profile],
                [tx('form.club','Club'), a.club],
                [lang==='ar'?'الوظيفة':'Designation', a.designation ? (lang==='ar' ? (DESIG_AR[a.designation]||a.designation) : a.designation) : null],
                [tx('form.residencyStatus','Residency status'), a.residency_status],
                ['الفئات المستهدفة', a.target_category ? targetCategoryLabel(a.target_category, lang) : null],
                [tx('form.qssNumber','QSS number'), a.qss_number],
                [tx('athletes.joinedQPC','Joined QPC'), formatFriendlyDate(a.join_date, lang==='ar')],
                [lang==='ar'?'فترة الحالة المؤقتة':'Temporary status dates', statusDates],
              ].filter(([k, v]) => k && v)

              if (fields.length === 0) return null
              return (
                <div className="info-card">
                  <div className="info-title" style={{ marginBottom:10 }}>{lang==='ar'?'نظرة عامة على الرياضي':'Athlete overview'}</div>
                  <div style={{ display:'grid', gridTemplateColumns:'repeat(2, 1fr)', gap:'4px 16px' }}>
                    {fields.map(([k,v]) => (
                      <div key={k} className="detail-row" style={{ minWidth:0 }}>
                        <span className="dk">{k}</span>
                        <span className="dv athlete-overview-value" style={{ overflow:'hidden', textOverflow:'ellipsis', whiteSpace:'nowrap' }}>{v}</span>
                      </div>
                    ))}
                  </div>
                </div>
              )
            })()}

            {/* SPORTS — multi-sport / per-sport-coach assignments via the
                athlete_sports junction table. Additive: does not replace
                the legacy single sport/coach fields shown below yet. */}
            <AthleteSportsCard athlete={a} coaches={coaches} sportsList={sportsList} lang={lang} profile={profile} onChanged={onRefresh} />

            {/* COACHES — Current Coaches derived from athlete_sports (not
                the legacy single coach_id), deduplicated by coach, each
                showing the sport(s) they coach this athlete in. */}
            <div className="info-card">
              <div className="info-title">{lang==='ar'?'المدربون الحاليون':'Current Coaches'} <span style={{ fontSize:10, fontWeight:400, textTransform:'none', letterSpacing:0 }}>— {lang==='ar'?'انقر للعرض':'click to view'}</span></div>
              {(() => {
                const rows = athleteSportsByAthlete[a.id] || []
                const byCoach = new Map()
                for (const r of rows) {
                  if (!r.coachId) continue
                  if (!byCoach.has(r.coachId)) byCoach.set(r.coachId, { id: r.coachId, name: r.coachName, name_ar: r.coachNameAr, sports: [] })
                  if (r.sportName) byCoach.get(r.coachId).sports.push(r.sportName)
                }
                const currentCoaches = [...byCoach.values()]
                if (currentCoaches.length === 0) return <div style={{ padding:'8px 0', fontSize:13, color:'var(--text3)' }}>{lang==='ar'?'لم يتم تعيين مدرب':'No coach assigned'}</div>
                return currentCoaches.map(c => (
                  <DashRow key={c.id} onClick={() => onNav('coaches', { coachId: c.id })}>
                    <div className="av" style={{ width:28, height:28, fontSize:10, background:'#009F6B', flexShrink:0 }}>{initials(c.name || '?')}</div>
                    <div style={{ flex:1 }}>
                      <div style={{ fontSize:13, fontWeight:500 }}>{lang==='ar' && c.name_ar ? c.name_ar : (c.name || '—')}</div>
                      <div style={{ fontSize:11, color:'#9aa3b2' }}>{c.sports.join(', ')}</div>
                    </div>
                  </DashRow>
                ))
              })()}
              <AthleteCoachHistory athleteId={String(a.id)} coaches={coaches} employees={employees} lang={lang} />
            </div>

            {/* PASSPORT & ID — gated to admin visibility; blank expiry rows
                are hidden entirely, but an expired date is always shown and
                clearly marked. */}
            {canEdit(profile) && (a.passport_number || a.id_number) && (
              <div className="info-card">
                <div className="info-title">{tx('profile.passportID','Passport & ID')}</div>
                {a.passport_number && (() => {
                  const expired = a.passport_expiry && new Date(a.passport_expiry) < new Date()
                  return (
                    <>
                      <div className="detail-row"><span className="dk">{tx('form.passportNumber','Passport number')}</span><span className="dv">{a.passport_number}</span></div>
                      {a.passport_expiry && (
                        <div className="detail-row">
                          <span className="dk">{tx('form.passportExpiry','Passport expiry')}</span>
                          <span className="dv" style={{ color: expired ? '#dc2626' : 'inherit' }}>
                            {formatFriendlyDate(a.passport_expiry, lang==='ar')}
                            {expired && <span style={{ marginLeft:6, fontSize:10, color:'#dc2626', fontWeight:600 }}>{lang==='ar'?'منتهية':'EXPIRED'}</span>}
                          </span>
                        </div>
                      )}
                    </>
                  )
                })()}
                {a.id_number && (() => {
                  const expired = a.id_expiry && new Date(a.id_expiry) < new Date()
                  return (
                    <>
                      <div className="detail-row"><span className="dk">{lang==='ar'?'الرقم الشخصي':'Qatar ID number'}</span><span className="dv">{a.id_number}</span></div>
                      {a.id_expiry && (
                        <div className="detail-row">
                          <span className="dk">{lang==='ar'?'انتهاء الهوية':'ID expiry'}</span>
                          <span className="dv" style={{ color: expired ? '#dc2626' : 'inherit' }}>
                            {formatFriendlyDate(a.id_expiry, lang==='ar')}
                            {expired && <span style={{ marginLeft:6, fontSize:10, color:'#dc2626', fontWeight:600 }}>{lang==='ar'?'منتهية':'EXPIRED'}</span>}
                          </span>
                        </div>
                      )}
                    </>
                  )
                })()}
              </div>
            )}

            {/* PERSONAL BESTS */}
            {bests.length > 0 && (
              <div className="info-card">
                <div className="info-title">{tx('profile.personalBests','Personal bests')}</div>
                {bests.map(r => (
                  <div key={r.id} style={{ display:'flex', alignItems:'center', gap:10, padding:'8px 0', borderBottom:'1px solid var(--border)' }}>
                    <span style={{ fontSize:16, flexShrink:0 }}>{r.medal==='gold'?'🥇':r.medal==='silver'?'🥈':r.medal==='bronze'?'🥉':'📋'}</span>
                    <div style={{ flex:1 }}>
                      <div style={{ fontSize:13, fontWeight:500 }}>{r.discipline}</div>
                      <div style={{ fontSize:11, color:'var(--text2)' }}>{r.event_name}</div>
                    </div>
                    <span style={{ fontSize:13, fontWeight:600, color:'#0085C7' }}>{r.result}</span>
                  </div>
                ))}
              </div>
            )}

            {/* COMPETITION HISTORY — collapses to a compact single line
                when empty instead of a large empty card. */}
            {myEvents.length === 0 ? (
              <div className="info-card" style={{ padding:'12px 16px' }}>
                <div style={{ display:'flex', alignItems:'center', gap:8, fontSize:13, color:'var(--text3)' }}>
                  <i className="ti ti-trophy" />
                  {lang==='ar'?'سجل المنافسات':'Competition history'}
                  <span style={{ fontStyle:'italic' }}>— {lang==='ar'?'لا يوجد تسجيل بعد':'not registered yet'}</span>
                </div>
              </div>
            ) : (
            <div className="info-card">
              <div className="info-title" style={{ marginBottom: competitionExpanded ? 14 : 0, cursor:'pointer', display:'flex', justifyContent:'space-between', alignItems:'center' }}
                onClick={() => setCompetitionExpanded(v => !v)}>
                <span>
                  {lang==='ar'?'سجل المنافسات':'Competition history'}
                  <span style={{ marginLeft:8, fontSize:11, fontWeight:400, color:'var(--text3)', textTransform:'none', letterSpacing:0 }}>{myEvents.length}</span>
                </span>
                <i className={`ti ti-chevron-${competitionExpanded ? 'up' : 'down'}`} style={{ fontSize:16, color:'var(--text3)' }} />
              </div>
              {competitionExpanded && (
                <div style={{ position:'relative' }}>
                    <div style={{ position:'absolute', left:15, top:6, bottom:6, width:2, background:'var(--border)', borderRadius:2 }} />
                    {myEvents.map(ev => {
                      const evResults = (results||[]).filter(r => r.athlete_id === a.id && r.event_name === ev.name)
                      const medals    = evResults.filter(r => r.medal)
                      const dotColor  = ev.status==='Completed' ? medals.length>0 ? '#f1c40f' : '#009F6B' : ev.status==='Upcoming' ? '#0085C7' : ev.status==='Registration Open' ? '#8b5cf6' : '#9aa3b2'
                      return (
                        <div key={ev.id} style={{ display:'flex', gap:14, marginBottom:16, position:'relative' }}>
                          <div style={{ width:32, height:32, borderRadius:'50%', background:dotColor+'20', border:`2px solid ${dotColor}`, display:'flex', alignItems:'center', justifyContent:'center', flexShrink:0, zIndex:1 }}>
                            {ev.status==='Completed' && medals.length>0
                              ? <span style={{ fontSize:14 }}>{medals[0].medal==='gold'?'🥇':medals[0].medal==='silver'?'🥈':'🥉'}</span>
                              : <i className={`ti ${ev.status==='Completed'?'ti-check':'ti-calendar'}`} style={{ fontSize:13, color:dotColor }} />
                            }
                          </div>
                          <div style={{ flex:1, paddingTop:4 }}>
                            <div style={{ fontSize:13, fontWeight:600, marginBottom:2 }}>{ev.name}</div>
                            <div style={{ fontSize:11, color:'var(--text2)', marginBottom:4, display:'flex', gap:10, flexWrap:'wrap' }}>
                              <span><i className="ti ti-map-pin" style={{ fontSize:11, marginRight:3 }} />{ev.venue}</span>
                              <span><i className="ti ti-calendar" style={{ fontSize:11, marginRight:3 }} />{ev.start_date}</span>
                            </div>
                            <div style={{ display:'flex', gap:6, flexWrap:'wrap' }}>
                              <span className="badge badge-blue" style={{ fontSize:10 }}>{ev.sport}</span>
                              <span className="badge" style={{ fontSize:10, background:dotColor+'15', color:dotColor }}>{ev.status}</span>
                              {medals.map(r => <span key={r.id} style={{ fontSize:11 }}>{r.medal==='gold'?'🥇':r.medal==='silver'?'🥈':'🥉'} {r.discipline} — {r.result}</span>)}
                            </div>
                          </div>
                        </div>
                      )
                    })}
                  </div>
              )}
            </div>
            )}

            {/* NOTES */}
            <div className="info-card">
              <div style={{ display:'flex', justifyContent:'space-between', alignItems:'center', marginBottom:10 }}>
                <div className="info-title" style={{ margin:0 }}>
                  {lang==='ar'?'ملاحظات':'Notes'}
                  <span style={{ marginLeft:6, fontSize:10, fontWeight:400, color:'var(--text3)', textTransform:'none', letterSpacing:0 }}>— {lang==='ar'?'خاص، يظهر للمسؤولين فقط':'private, visible to admins only'}</span>
                </div>
                {canEdit(profile) && (
                  notesChanged ? (
                    <button onClick={() => saveNotes(a.id)} disabled={savingNotes}
                      style={{ padding:'4px 12px', background:'#0085C7', color:'#fff', border:'none', borderRadius:7, fontSize:12, fontWeight:500, cursor:'pointer', display:'flex', alignItems:'center', gap:5, fontFamily:'DM Sans, sans-serif' }}>
                      {savingNotes ? (lang==='ar'?'جارٍ الحفظ…':'Saving…') : <><i className="ti ti-device-floppy" style={{ fontSize:13 }} /> {lang==='ar'?'حفظ':'Save'}</>}
                    </button>
                  ) : notesSavedAt ? (
                    <span style={{ fontSize:11, color:'#009F6B', display:'flex', alignItems:'center', gap:4 }}>
                      <i className="ti ti-circle-check" style={{ fontSize:13 }} /> {lang==='ar'?'تم الحفظ':'Saved'}
                    </span>
                  ) : null
                )}
              </div>
              {canEdit(profile)
                ? <textarea
                    value={notes}
                    onChange={e => { setNotes(e.target.value); setNotesChanged(true) }}
                    placeholder={lang==='ar'?'أضف ملاحظات عن هذا الرياضي…':'Add notes about this athlete…'}
                    style={{ width:'100%', minHeight:100, padding:'10px 12px', borderRadius:9, border:'1px solid var(--border)', background:'var(--surface)', fontSize:13, color:'var(--text)', outline:'none', resize:'vertical', fontFamily:'DM Sans, sans-serif', lineHeight:1.6, transition:'border .15s' }}
                    onFocus={e => e.target.style.borderColor='#0085C7'}
                    onBlur={e => e.target.style.borderColor='var(--border)'}
                  />
                : a.notes
                  ? <p style={{ fontSize:13, color:'var(--text2)', lineHeight:1.6 }}>{a.notes}</p>
                  : <div style={{ fontSize:13, color:'var(--text3)', fontStyle:'italic' }}>{lang==='ar'?'لا توجد ملاحظات بعد.':'No notes added yet.'}</div>
              }
            </div>

            {/* CAREER HISTORY */}
            <CareerHistory personId={a.id} personType="athlete" personName={lang==='ar'&&a.name_ar?a.name_ar:a.name} />

            {/* DOCUMENTS — one merged section per athlete: shared identity
                documents (Photo/Original Passport/Qatar ID, from
                person_shared_documents) plus athlete-specific documents,
                deduplicated by mergeDocuments() above. No separate Shared
                Documents card. */}
            <div className="info-card" id="athlete-documents-section">
              <div style={{ display:'flex', justifyContent:'space-between', alignItems:'center', marginBottom: documentsExpanded ? 14 : 0 }}>
                <div className="info-title" style={{ margin:0, cursor:'pointer' }} onClick={() => setDocumentsExpanded(v => !v)}>{lang==='ar'?'الوثائق':'Documents'} <span style={{ marginLeft:8, fontSize:11, fontWeight:400, color:'var(--text3)', textTransform:'none', letterSpacing:0 }}>{myDocs.length} {lang==='ar'?'ملف':`file${myDocs.length!==1?'s':''}`}</span></div>
                <div style={{ display:'flex', alignItems:'center', gap:10 }}>
                  <button onClick={() => downloadAllDocuments(a.name, myDocs, setDownloadingAll, lang==='ar', canEdit(profile))}
                    disabled={myDocs.length === 0 || downloadingAll}
                    style={{ display:'flex', alignItems:'center', gap:5, padding:'5px 10px', borderRadius:7, border:'1px solid var(--border)', background: myDocs.length===0 ? 'var(--surface2)' : 'var(--surface)', color: myDocs.length===0 ? 'var(--text3)' : 'var(--text2)', fontSize:11.5, cursor: myDocs.length===0||downloadingAll ? 'default' : 'pointer', opacity: downloadingAll ? .7 : 1 }}>
                    {downloadingAll
                      ? <><div style={{ width:11, height:11, border:'2px solid var(--text3)', borderTopColor:'transparent', borderRadius:'50%', animation:'spin .7s linear infinite' }} />{lang==='ar'?'جارٍ التحميل…':'Preparing…'}</>
                      : <><i className="ti ti-download" style={{ fontSize:13 }} />{lang==='ar'?'تحميل الكل':'Download all'}</>}
                  </button>
                  <i className={`ti ti-chevron-${documentsExpanded ? 'up' : 'down'}`} style={{ fontSize:16, color:'var(--text3)', cursor:'pointer' }} onClick={() => setDocumentsExpanded(v => !v)} />
                </div>
              </div>
              {documentsExpanded && canEdit(profile) && (
                <div style={{ display:'flex', gap:8, marginBottom:16, padding:'10px 12px', background:'var(--surface2)', borderRadius:10, alignItems:'center', direction:'ltr' }}>
                  <div style={{ flex:1, position:'relative' }}>
                    <button onClick={() => setDocDropOpen(v=>!v)}
                      style={{ width:'100%', display:'flex', alignItems:'center', justifyContent:'space-between', padding:'7px 10px', borderRadius:8, border:'1px solid var(--border)', background:'var(--surface)', fontSize:12, color: docType ? 'var(--text)' : 'var(--text3)', cursor:'pointer', fontFamily:'DM Sans, sans-serif', direction: lang==='ar'?'rtl':'ltr' }}>
                      <span>{docType ? (lang==='ar'?(DOC_TYPES_AR[docType]||docType):docType) : (lang==='ar'?'اختر نوع الوثيقة':'Select document type')}</span>
                      <i className="ti ti-chevron-down" style={{ fontSize:12, color:'var(--text3)' }} />
                    </button>
                    {docDropOpen && (
                      <div onMouseDown={e => e.stopPropagation()} style={{ position:'fixed', zIndex:9999, background:'var(--surface)', border:'1px solid var(--border)', borderRadius:10, boxShadow:'0 8px 24px rgba(0,0,0,.15)', minWidth:200, maxHeight:280, overflowY:'auto', direction: lang==='ar'?'rtl':'ltr' }}
                        ref={el => {
                          if (el) {
                            const btn = el.previousSibling
                            const rect = btn?.getBoundingClientRect()
                            if (rect) {
                              const spaceBelow = window.innerHeight - rect.bottom
                              const dropH = Math.min(280, DOC_TYPES.length * 38)
                              if (spaceBelow < dropH + 8) {
                                el.style.top = 'auto'; el.style.bottom = (window.innerHeight - rect.top + 4) + 'px'
                              } else {
                                el.style.top = (rect.bottom+4)+'px'; el.style.bottom = 'auto'
                              }
                              el.style.left=rect.left+'px'; el.style.width=rect.width+'px'
                            }
                          }
                        }}>
                        {DOC_TYPES.map(t => (
                          <div key={t} onClick={() => { setDocType(t); setDocDropOpen(false) }}
                            style={{ padding:'9px 14px', fontSize:12, cursor:'pointer', background: t===docType?'var(--surface2)':'transparent', fontWeight: t===docType?600:400, color: t===docType?'#0085C7':'var(--text)' }}
                            onMouseEnter={e => e.currentTarget.style.background='var(--surface2)'}
                            onMouseLeave={e => e.currentTarget.style.background=t===docType?'var(--surface2)':'transparent'}>
                            {lang==='ar'?(DOC_TYPES_AR[t]||t):t}
                          </div>
                        ))}
                      </div>
                    )}
                  </div>
                  <button onClick={() => docInput.current.click()} disabled={docUploading || !docType}
                    style={{ display:'flex', alignItems:'center', gap:6, padding:'7px 14px', background: !docType ? 'var(--text3)' : '#0085C7', color:'#fff', border:'none', borderRadius:8, fontSize:12, fontWeight:500, cursor: (docUploading || !docType) ? 'default' : 'pointer', flexShrink:0, fontFamily:'DM Sans, sans-serif', opacity: !docType ? .6 : 1 }}>
                    {docUploading ? <><div style={{ width:12, height:12, border:'2px solid rgba(255,255,255,.4)', borderTopColor:'#fff', borderRadius:'50%', animation:'spin .7s linear infinite' }} />{lang==='ar'?'جارٍ الرفع…':'Uploading…'}</> : <><i className="ti ti-upload" style={{ fontSize:14 }} />{lang==='ar'?'رفع':'Upload'}</>}
                  </button>
                  <input ref={docInput} type="file" style={{ display:'none' }} accept=".pdf,.jpg,.jpeg,.png,.doc,.docx" onChange={e => { if(e.target.files[0]) requestDocUpload(a.id, e.target.files[0], docsByType) }} />
                </div>
              )}
              {!documentsExpanded ? null : myDocs.length === 0
                ? <div className="empty" style={{ padding:'20px 0' }}>{lang==='ar'?'لم يتم رفع وثائق بعد.':'No documents uploaded yet.'}</div>
                : DOC_TYPES.map(type => {
                    const typeDocs = docsByType[type]
                    if (typeDocs.length === 0) return null
                    if (!canEdit(profile) && type === 'Mission Passport') return null
                    const color = DOC_COLORS[type]
                    const icon  = DOC_ICONS[type]
                    return (
                      <div key={type} style={{ marginBottom:14 }}>
                        <div style={{ display:'flex', alignItems:'center', gap:6, marginBottom:6 }}>
                          <i className={`ti ${icon}`} style={{ fontSize:13, color }} />
                          <span style={{ fontSize:11, fontWeight:600, color }}>{lang==='ar' ? (DOC_TYPES_AR[type]||type) : type}</span>
                        </div>
                        {typeDocs.map(doc => (
                          <div key={`${doc._source}-${doc.id}`} style={{ display:'flex', alignItems:'center', gap:10, padding:'9px 10px', background:'var(--surface2)', borderRadius:9, marginBottom:6, border:'1px solid var(--border)' }}>
                            <div style={{ width:34, height:34, borderRadius:8, background:color+'15', display:'flex', alignItems:'center', justifyContent:'center', flexShrink:0 }}>
                              <i className={`ti ${icon}`} style={{ fontSize:16, color }} />
                            </div>
                            <div style={{ flex:1, minWidth:0 }}>
                              <div style={{ fontSize:13, fontWeight:500, overflow:'hidden', textOverflow:'ellipsis', whiteSpace:'nowrap' }}>{doc.name}</div>
                              <div style={{ fontSize:11, color:'var(--text3)', marginTop:2 }}>{formatFileSize(doc.file_size)} · {doc.uploaded_at?.slice(0,10)}</div>
                            </div>
                            <div style={{ display:'flex', gap:6, flexShrink:0 }}>
                              {(canEdit(profile) || doc.type !== 'Mission Passport') && (
                                <>
                                  <button
                                    onClick={() => downloadDoc(doc.file_url, a.name, doc.type, doc.name)}
                                    style={{ display:'flex', alignItems:'center', justifyContent:'center', width:28, height:28, borderRadius:7, background:'var(--surface)', border:'1px solid var(--border)', color:'var(--text2)', cursor:'pointer', fontSize:14 }} title={lang==='ar'?'تحميل':'Download'}>
                                    <i className="ti ti-download" />
                                  </button>
                                  <DocPreviewButton url={doc.file_url} name={doc.name} />
                                </>
                              )}
                              {canEdit(profile) && (
                                <button onClick={() => setDocConfirm(doc)}
                                  style={{ display:'flex', alignItems:'center', justifyContent:'center', width:28, height:28, borderRadius:7, background:'#fef2f2', border:'1px solid #fca5a5', color:'#dc2626', cursor:'pointer' }} title={lang==='ar'?'حذف':'Delete'}>
                                  <i className="ti ti-trash" style={{ fontSize:14 }} />
                                </button>
                              )}
                            </div>
                          </div>
                        ))}
                      </div>
                    )
                  })
              }
            </div>
          </div>
        </div>
        <style>{`@keyframes spin { to { transform: rotate(360deg) } }`}</style>
      </div>
    )
  }

  // ── LIST VIEW ──
  function startEdit() { setEditMode(true); setEdits({}); setMultiSportEdits({}); setPrimarySportEdits({}); setMultiSportPopoverId(null) }
  function cancelEdit() {
    const changedCount = Object.keys(edits).length + Object.keys(multiSportEdits).length + Object.keys(primarySportEdits).length
    if (changedCount > 0) {
      const ok = window.confirm(
        lang === 'ar'
          ? `لديك ${changedCount} تغييرات غير محفوظة. هل تريد تجاهلها؟`
          : `You have ${changedCount} unsaved change${changedCount > 1 ? 's' : ''}. Discard them?`
      )
      if (!ok) return
    }
    setEditMode(false); setEdits({}); setMultiSportEdits({}); setPrimarySportEdits({}); setMultiSportPopoverId(null)
  }
  function setEdit(id, field, value) {
    setEdits(prev => {
      const athlete = athletes.find(a => a.id === id)
      // Only actually record a change if the new value differs from what's
      // already stored — flipping a field back to its original value should
      // remove it from the changed set, not leave a no-op update queued.
      if (athlete && athlete[field] === value) {
        const nextForId = { ...prev[id] }
        delete nextForId[field]
        if (Object.keys(nextForId).length === 0) {
          const next = { ...prev }
          delete next[id]
          return next
        }
        return { ...prev, [id]: nextForId }
      }
      return { ...prev, [id]: { ...prev[id], [field]: value } }
    })
  }
  function getVal(a, field) {
    return edits[a.id]?.[field] !== undefined ? edits[a.id][field] : a[field]
  }

  // The athlete's current full sport-assignment set — a pending edit from
  // the multi-sport popover takes priority; otherwise the real
  // athlete_sports junction rows; otherwise falls back to the single
  // legacy sport/sport_category/coach_id columns (resolved to a real
  // sportsList entry, so it carries a genuine sportId too) as a one-item
  // list, so an athlete with no junction rows yet still shows their
  // existing sport pre-checked when the popover opens.
  function getAthleteSports(a) {
    if (multiSportEdits[a.id]) return multiSportEdits[a.id]
    const rows = athleteSportsByAthlete[a.id]
    if (rows?.length) return rows
    if (!a.sport) return []
    const matched = sportsList.find(s => s.name === a.sport && (!a.sport_category || s.category === a.sport_category)) || sportsList.find(s => s.name === a.sport)
    return matched ? [{ sportId: matched.id, sportName: matched.name, sportCategory: matched.category, coachId: a.coach_id || null }] : []
  }
  // Identity is the real sports.id from the catalog (sport param is the
  // full { id, name, category } row from sportsList) — never a name
  // string — so there's no name/category matching left to do (and
  // possibly get wrong) at save time.
  function toggleAthleteSport(a, sport) {
    setMultiSportEdits(prev => {
      const current = prev[a.id] || getAthleteSports(a)
      const exists = current.some(r => r.sportId === sport.id)
      const next = exists
        ? current.filter(r => r.sportId !== sport.id)
        : [...current, { sportId: sport.id, sportName: sport.name, sportCategory: sport.category, coachId: null }]
      return { ...prev, [a.id]: next }
    })
  }
  function setAthleteSportCoach(a, sportId, coachId) {
    setMultiSportEdits(prev => {
      const current = prev[a.id] || getAthleteSports(a)
      return { ...prev, [a.id]: current.map(r => r.sportId === sportId ? { ...r, coachId } : r) }
    })
  }

  async function saveAllEdits() {
    if (savingAll) return // prevent duplicate save clicks while a save is in flight
    const changed = Object.entries(edits)
    const multiSportChanged = Object.entries(multiSportEdits)
    const primarySportChanged = Object.entries(primarySportEdits)
    if (changed.length === 0 && multiSportChanged.length === 0 && primarySportChanged.length === 0) { setEditMode(false); return }
    setSavingAll(true)
    try {
      const results = await Promise.allSettled(changed.map(([id, fields]) =>
        supabase.from('athletes').update(fields).eq('id', parseInt(id))
      ))

      const succeededIds = []
      const failed = [] // { id, name, message }
      results.forEach((res, i) => {
        const [id] = changed[i]
        const athlete = athletes.find(a => a.id === parseInt(id))
        const name = athlete?.name || `#${id}`
        if (res.status === 'rejected') {
          failed.push({ id, name, message: res.reason?.message || 'Request failed' })
        } else if (res.value?.error) {
          failed.push({ id, name, message: res.value.error.message })
        } else {
          succeededIds.push(id)
        }
      })

      if (succeededIds.length > 0) {
        toast(
          failed.length === 0
            ? `${succeededIds.length} athlete${succeededIds.length > 1 ? 's' : ''} updated`
            : `${succeededIds.length} updated, ${failed.length} failed`,
          failed.length === 0 ? 'success' : 'error'
        )
      } else if (multiSportChanged.length > 0 || Object.keys(primarySportEdits).length > 0) {
        // Sport-only edits (multi-sport popover or the white dropdown)
        // never touch the athletes table directly via the bulk update
        // above, so they wouldn't otherwise get their own confirmation.
        toast(lang==='ar' ? 'تم تحديث رياضات اللاعبين' : 'Athlete sports updated', 'success')
      }

      // The white "Sport" dropdown edits the athlete's PRIMARY
      // athlete_sports relationship — the canonical source of truth.
      // The dropdown itself now only ever stores a real sports.id
      // (primarySportEdits), so no name/category catalog lookup is
      // needed here at all — that legacy resolution path (matching a
      // typed/derived name string back to a sportsList row) is what
      // broke for any sport whose plain scalar name didn't exactly match
      // a catalog entry (e.g. "Athletics" vs "Para Athletics"). Covers
      // every case: no existing rows -> create one; one or more existing
      // rows -> only the row flagged is_primary (or the sole row) is
      // replaced/updated, any other assigned sports are left completely
      // untouched.
      const sportSyncTargets = Object.entries(primarySportEdits).filter(([id]) => succeededIds.includes(id) || !edits[id])
      let sportSyncFailed = 0
      const sportSyncErrors = [] // { athleteId, message } — surfaced in the toast, not just the console
      function logSportSyncError(athleteId, operation, payload, error) {
        console.error('[Athlete sport sync]', { athleteId, operation, payload, error, message: error?.message, details: error?.details, hint: error?.hint, code: error?.code })
        sportSyncErrors.push({ athleteId, message: error?.message || error?.hint || error?.details || String(error) })
        sportSyncFailed++
      }
      if (sportSyncTargets.length > 0) {
        await Promise.all(sportSyncTargets.map(async ([id, pending]) => {
          const athleteId = parseInt(id)
          const existingRows = athleteSportsByAthlete[athleteId] || []
          const primaryRow = existingRows.find(r => r.isPrimary) || (existingRows.length === 1 ? existingRows[0] : null)
          console.log('[Athlete sport sync] before', { athleteId, pending, existingRows })

          // Cleared to blank — remove the primary relationship (if any);
          // any other assigned sports for this athlete are untouched.
          if (!pending) {
            if (primaryRow) {
              const { data, error: delErr } = await supabase.from('athlete_sports').delete().eq('id', primaryRow.rowId).select()
              if (delErr) { logSportSyncError(athleteId, 'delete (clear primary)', { id: primaryRow.rowId }, delErr); return }
              if (!data?.length) { logSportSyncError(athleteId, 'delete (clear primary) — 0 rows affected', { id: primaryRow.rowId }, { message: 'DELETE matched no row — the rowId no longer exists' }); return }
            }
            const { data, error: mirrorErr } = await supabase.from('athletes').update({ sport: null, sport_category: null, coach_id: null }).eq('id', athleteId).select()
            if (mirrorErr) { logSportSyncError(athleteId, 'mirror update (clear)', { sport: null }, mirrorErr); return }
            return
          }

          // A row for this exact sport may already exist for this athlete
          // (e.g. as a non-primary secondary assignment) — athlete_sports
          // has a UNIQUE(athlete_id, sport_id) constraint, so inserting a
          // second row for the same sport would fail outright. Update
          // that row in place instead of inserting a duplicate.
          const rowForThisSport = existingRows.find(r => r.sportId === pending.sportId)
          let branch, writeResult

          if (primaryRow && primaryRow.rowId === rowForThisSport?.rowId) {
            // Unchanged sport (possibly just re-saved) — nothing to move,
            // leave the row exactly as it is.
            branch = 'unchanged'
          } else if (rowForThisSport) {
            // The target sport already exists as a different (non-primary)
            // row — point that row's data at what the dropdown intends
            // rather than violating the unique constraint with a new row.
            branch = 'update (existing row for target sport)'
            const payload = { coach_id: rowForThisSport.coachId }
            writeResult = await supabase.from('athlete_sports').update(payload).eq('id', rowForThisSport.rowId).select()
            if (writeResult.error) { logSportSyncError(athleteId, branch, { id: rowForThisSport.rowId, ...payload }, writeResult.error); return }
            if (!writeResult.data?.length) { logSportSyncError(athleteId, branch + ' — 0 rows affected', { id: rowForThisSport.rowId, ...payload }, { message: 'UPDATE matched no row' }); return }
          } else if (primaryRow) {
            // Update the SAME row in place — never delete-and-reinsert,
            // which would risk losing it if a later step failed, and
            // would needlessly change its id. Coach carries over only if
            // the sport is actually unchanged; switching to a different
            // sport clears it, since the old coach may not even coach
            // the new sport.
            branch = 'update (primary row)'
            const payload = { sport_id: pending.sportId, coach_id: primaryRow.sportId === pending.sportId ? primaryRow.coachId : null }
            writeResult = await supabase.from('athlete_sports').update(payload).eq('id', primaryRow.rowId).select()
            if (writeResult.error) { logSportSyncError(athleteId, branch, { id: primaryRow.rowId, ...payload }, writeResult.error); return }
            if (!writeResult.data?.length) {
              // The row this was meant to update no longer exists (stale
              // local state) — never silently drop the person's
              // selection; fall back to inserting a fresh relationship
              // for it instead.
              branch = 'update (primary row) 0-rows -> fallback insert'
              const insertPayload = { athlete_id: athleteId, sport_id: pending.sportId, coach_id: null }
              writeResult = await supabase.from('athlete_sports').insert(insertPayload).select()
              if (writeResult.error) { logSportSyncError(athleteId, branch, insertPayload, writeResult.error); return }
              if (!writeResult.data?.length) { logSportSyncError(athleteId, branch + ' — insert returned no row', insertPayload, { message: 'INSERT returned no row' }); return }
            }
          } else {
            // Never forces is_primary — an athlete can have multiple
            // sports with none marked primary; this just adds a plain
            // relationship for whichever sport the dropdown was set to.
            // This is the only reachable branch for an athlete with zero
            // existing athlete_sports rows.
            branch = 'insert (new relationship)'
            const payload = { athlete_id: athleteId, sport_id: pending.sportId, coach_id: null }
            writeResult = await supabase.from('athlete_sports').insert(payload).select()
            if (writeResult.error) { logSportSyncError(athleteId, branch, payload, writeResult.error); return }
            if (!writeResult.data?.length) { logSportSyncError(athleteId, branch + ' — insert returned no row', payload, { message: 'INSERT returned no row' }); return }
          }
          console.log('[Athlete sport sync] write result', { athleteId, branch, data: writeResult?.data })
        }))
        // Re-derive the scalar mirror columns from each affected athlete's
        // (possibly new) primary row, same convention as Add/Edit Athlete.
        // Awaited fully — including the mirror write and the final
        // re-fetch into athleteSportsByAthlete — BEFORE primarySportEdits
        // is cleared, so pending state is never dropped ahead of the
        // canonical relationship actually being confirmed and reflected
        // in local state.
        await refreshAthleteSportsByAthlete()
        const { data: freshRows, error: freshErr } = await supabase.from('athlete_sports')
          .select('athlete_id, sport_id, coach_id, is_primary, sports(name, category)')
          .in('athlete_id', sportSyncTargets.map(([id]) => parseInt(id)))
        if (freshErr) console.error('[Athlete sport sync]', { operation: 'refetch for mirror', error: freshErr, message: freshErr.message, details: freshErr.details, hint: freshErr.hint, code: freshErr.code })
        console.log('[Athlete sport sync] after (fresh rows for affected athletes)', freshRows)
        const byAthlete = {}
        for (const r of (freshRows || [])) { (byAthlete[r.athlete_id] ||= []).push(r) }
        await Promise.all(sportSyncTargets.map(async ([id]) => {
          const athleteId = parseInt(id)
          const rows = byAthlete[athleteId] || []
          const primary = rows.find(r => r.is_primary) || rows[0] || null
          const mirrorPayload = {
            sport: primary?.sports?.name || null,
            sport_category: primary?.sports?.category || null,
            coach_id: primary?.coach_id || null,
          }
          const { data, error: mirrorErr } = await supabase.from('athletes').update(mirrorPayload).eq('id', athleteId).select()
          if (mirrorErr) logSportSyncError(athleteId, 'mirror update (post-sync)', mirrorPayload, mirrorErr)
        }))
        // Refresh local athleteSportsByAthlete BEFORE clearing pending
        // edits — never drop primarySportEdits ahead of the canonical
        // relationship being confirmed and reflected in local state.
        await refreshAthleteSportsByAthlete()
        setPrimarySportEdits({})
      }

      // Explicit multi-sport edits (from the "Manage sports" popover) are
      // the more complete, deliberate edit — replace the athlete's full
      // athlete_sports set with exactly what was checked there. Every row
      // already carries a real sportId (the popover is built directly
      // from sportsList, the live DB catalog, and toggles by that id —
      // not by name/category matching, which could silently drop a sport
      // whose display label didn't exactly match the catalog's stored
      // name/category and previously caused a checked sport to just not
      // get saved). Every write is checked for {error} too — previously
      // fired without inspecting the result, so an RLS rejection was
      // completely silent.
      let multiSportFailed = 0
      if (multiSportChanged.length > 0) {
        await Promise.all(multiSportChanged.map(async ([id, rows]) => {
          const athleteId = parseInt(id)
          const validRows = rows.filter(r => r.sportId != null)
          const { data: delData, error: delErr } = await supabase.from('athlete_sports').delete().eq('athlete_id', athleteId).select()
          if (delErr) { logSportSyncError(athleteId, '+Sports delete (replace set)', { athlete_id: athleteId }, delErr); return }
          if (validRows.length > 0) {
            const insertPayload = validRows.map((r, i) => ({ athlete_id: athleteId, sport_id: r.sportId, coach_id: r.coachId || null, is_primary: i === 0 }))
            const { data: insData, error: insErr } = await supabase.from('athlete_sports').insert(insertPayload).select()
            if (insErr) { logSportSyncError(athleteId, '+Sports insert (replace set)', insertPayload, insErr) }
          }
        }))
        setMultiSportEdits({})
        await refreshAthleteSportsByAthlete()
      }
      if (sportSyncFailed > 0 || multiSportFailed > 0) {
        const uniqueSportErrorMessages = [...new Set(sportSyncErrors.map(e => e.message).filter(Boolean))]
        const sportReason = uniqueSportErrorMessages.slice(0, 2).join(' · ')
        toast(
          lang==='ar'
            ? `تعذر حفظ رياضات بعض اللاعبين (${sportSyncFailed + multiSportFailed})${sportReason ? ` — ${sportReason}` : ' — راجع سجل وحدة التحكم (Console) للتفاصيل.'}`
            : `Could not save sport changes for ${sportSyncFailed + multiSportFailed} athlete(s)${sportReason ? ` — ${sportReason}` : '. Check the browser console for details.'}`,
          'error'
        )
      }
      if (failed.length > 0) {
        const names = failed.slice(0, 5).map(f => f.name).join(', ') + (failed.length > 5 ? `, +${failed.length - 5} more` : '')
        // Show the actual DB/validation error, not just which rows failed
        // — "Failed to update: X, Y" with no reason left admins unable to
        // tell a real constraint violation from a permissions issue from
        // a network blip.
        const uniqueMessages = [...new Set(failed.map(f => f.message).filter(Boolean))]
        const reason = uniqueMessages.slice(0, 2).join(' · ') + (uniqueMessages.length > 2 ? ` (+${uniqueMessages.length - 2} more reasons)` : '')
        toast(`Failed to update: ${names}${reason ? ` — ${reason}` : ''}`, 'error')
      }

      // One activity_log entry + one trusted-admin notification for the
      // whole batch, not one per athlete — only for rows that actually
      // succeeded, since a failed update never happened.
      if (isTrustedAdmin(profile) && succeededIds.length > 0) {
        const succeededNames = succeededIds.map(id => athletes.find(a => a.id === parseInt(id))?.name || `#${id}`)
        const changedFieldsSet = new Set()
        succeededIds.forEach(id => Object.keys(edits[id] || {}).forEach(f => changedFieldsSet.add(f)))
        logAdminActivity({
          actor: profile,
          action: 'updated',
          entityType: 'athlete',
          entityId: succeededIds.length === 1 ? succeededIds[0] : null,
          entityLabel: succeededIds.length === 1
            ? succeededNames[0]
            : `${succeededIds.length} athlete records`,
          module: 'athletes',
          metadata: {
            via: 'edit_list',
            athlete_ids: succeededIds,
            athlete_names: succeededNames,
            fields_changed: [...changedFieldsSet],
          },
        })
      }

      // Only clear edits for rows that actually succeeded — failed rows stay
      // in the edit set (and edit mode stays on) so the user can retry
      // without losing anything, per spec.
      if (failed.length > 0) {
        setEdits(prev => {
          const next = { ...prev }
          succeededIds.forEach(id => delete next[id])
          return next
        })
      } else {
        setEditMode(false)
        setEdits({})
        setMultiSportEdits({})
        setPrimarySportEdits({})
        setMultiSportPopoverId(null)
      }
      await onRefresh()
    } finally {
      setSavingAll(false)
    }
  }

  // ── COLUMN DEFINITIONS ──
  const ALL_COLS = [
    { key:'name',            label:tx('athletes.athleteEnglishName',"Athlete's English Name"), default:true,  editable:true  },
    { key:'name_ar',         label:tx('athletes.athleteArabicName',"Athlete's Arabic Name"),   default:false, editable:false },
    { key:'qss_number',      label:tx('athletes.qssNumber','QSS #'),          default:false, editable:false },
    { key:'id_number',       label:tx('athletes.qatarID','Qatar ID'),         default:false, editable:false },
    { key:'career_profile',  label:tx('athletes.careerProfile','Career Profile #'), default:false, editable:false },
    { key:'sport_category',  label:tx('athletes.sportCategory','Sport Category'), default:false,  editable:true  },
    { key:'sport',           label:tx('athletes.sport','Sport'),              default:true,  editable:true  },
    { key:'classification',  label:tx('athletes.classification','Classification'), default:false, editable:true },
    { key:'disability',            label:tx('athletes.disability','Disability'),                        default:false, editable:false },
    { key:'statistics_disability', label:lang==='ar' ? 'الإعاقة الإحصائية' : 'Statistics Disability', default:false,  editable:true  },
    { key:'nationality',     label:tx('athletes.nationality','Nationality'),  default:false,  editable:true  },
    { key:'gender',          label:tx('athletes.gender','Gender'),            default:false, editable:false },
    { key:'dob',             label:tx('athletes.dob','Date of Birth'),        default:false, editable:false },
    { key:'age',             label:tx('athletes.age','Age'),                  default:false, editable:false },
    { key:'residency_status', label:tx('athletes.residencyStatus','Residency Status'), default:false, editable:true },
    { key:'target_category',  label:lang==='ar' ? 'الفئات المستهدفة' : 'Targeted Athletes', default:false, editable:true },
    { key:'age_category',       label:tx('athletes.ageCategory','Age Category'),      default:false, editable:false },
    { key:'sport_age_category', label:tx('athletes.sportAgeCategory','Sport Age Cat.'), default:false, editable:false },
    { key:'coach_id',        label:tx('athletes.coach','Coach'),              default:true,  editable:true  },
    { key:'status',          label:tx('athletes.status','Status'),            default:true,  editable:true  },
    { key:'medical_status',  label:tx('athletes.medicalStatus','Medical Status'), default:true,  editable:false },
    { key:'phone',           label:tx('athletes.phone','Phone'),              default:false, editable:false },
    { key:'email',           label:tx('athletes.email','Email'),              default:false, editable:false },
    { key:'join_date',       label:tx('athletes.joinedQPC','Joined QPC'),     default:false, editable:false },
    { key:'passport_number', label:tx('athletes.passportNo','Passport No'),   default:false, editable:false },
    { key:'passport_expiry', label:tx('athletes.passportExpiry','Passport Expiry'), default:true, editable:false },
    { key:'id_expiry',       label:tx('athletes.idExpiry','ID Expiry'),       default:true,  editable:false },
    { key:'medals',          label:tx('athletes.medals','Medals'),            default:false, editable:false },
    { key:'documents',       label:tx('athletes.documents','Documents'),       default:false, editable:false },
    { key:'missing_documents', label: lang==='ar' ? 'الوثائق الناقصة' : 'Missing Documents', default:false, editable:false },
  ]
  // In Arabic, the locked identity column (اسم اللاعب بالعربي) leads the
  // column order — everywhere a column list is derived from ALL_COLS
  // (table, picker groups, PDF/Excel export) — while English keeps its
  // existing order (English name first) completely unchanged.
  if (lang === 'ar') {
    const nameArIdx = ALL_COLS.findIndex(c => c.key === 'name_ar')
    if (nameArIdx > 0) ALL_COLS.unshift(ALL_COLS.splice(nameArIdx, 1)[0])
  }

  function toggleCol(key) {
    if (key === primaryNameKey) return // always visible — follows the current language
    setVisibleCols(prev => prev.includes(key) ? prev.filter(k => k !== key) : [...prev, key])
  }
  const isVisible = key => visibleCols.includes(key)

  const changedCount = Object.keys(edits).length + Object.keys(multiSportEdits).length + Object.keys(primarySportEdits).length
  const inlineInput  = { padding:'5px 8px', borderRadius:7, border:'1px solid var(--border)', fontSize:12, background:'var(--surface)', color:'var(--text)', outline:'none', width:'100%', fontFamily:'DM Sans, sans-serif' }
  const inlineSelect = { ...inlineInput, cursor:'pointer' }
  // Fixed width for the sticky Athlete column (header + every cell) so its
  // left:0 sticky offset never shifts based on content length, and matching
  // header/body widths keep the column edges perfectly aligned.
  const STICKY_NAME_COL_WIDTH = 220

  // Render a cell value in view mode
  function renderCell(a, key) {
    const expired = v => v && new Date(v) < new Date()
    switch(key) {
      case 'name': return (
        <div style={{ display:'flex', alignItems:'center', gap:10 }}>
          {a.photo_url ? <img src={a.photo_url} alt={a.name} style={{ width:32, height:32, borderRadius:'50%', objectFit:'cover', flexShrink:0 }} /> : <Avatar name={a.name} id={a.id} />}
          <div>
            <div style={{ fontWeight:500 }}>{a.name}</div>
            <div style={{ fontSize:11, color:'#9aa3b2' }}>{tc(a.nationality)}</div>
          </div>
        </div>
      )
      case 'name_ar':          return <span style={{ color:'var(--text2)', direction:'rtl' }}>{a.name_ar||'—'}</span>
      case 'qss_number':       return <span style={{ color:'var(--text2)', fontFamily:'monospace', fontSize:12 }}>{a.qss_number || '—'}</span>
      case 'career_profile':   return <span style={{ color:'var(--text2)', fontFamily:'monospace', fontSize:12 }}>{a.career_profile || '—'}</span>
      case 'sport_category': {
        const rows = athleteSportsByAthlete[a.id]
        if (rows?.length) {
          const cats = [...new Set(rows.map(r => r.sportCategory).filter(Boolean))]
          if (cats.length === 0) return <span style={{ color:'var(--text3)' }}>—</span>
          return <div style={{ display:'flex', flexWrap:'wrap', gap:4 }}>{cats.map(cat => <Badge key={cat} label={lang==='ar' ? (SPORT_CATEGORY_NAMES_AR[cat]||cat) : cat} />)}</div>
        }
        return a.sport_category ? <Badge label={lang==='ar' ? (SPORT_CATEGORY_NAMES_AR[a.sport_category]||a.sport_category) : a.sport_category} /> : <span style={{ color:'var(--text3)' }}>—</span>
      }
      case 'sport': {
        const rows = athleteSportsByAthlete[a.id]
        if (rows?.length) {
          // Junction-sourced names are catalog form ("Para Athletics"/"SO
          // Athletics"/"Unified Athletics") — strip that prefix to match
          // SPORT_NAMES_AR's short-form keys, same convention used by the
          // page's filters/search and the PDF/Excel exports. Falls back to
          // the original catalog name if no Arabic translation is found.
          const stripSportPrefix = (name) => name ? name.replace(/^(Para |SO |Unified )/, '') : name
          const names = [...new Set(rows.map(r => {
            const short = stripSportPrefix(r.sportName)
            return lang === 'ar' ? (SPORT_NAMES_AR[short] || r.sportName) : r.sportName
          }).filter(Boolean))]
          if (names.length === 0) return <span style={{ color:'var(--text3)' }}>—</span>
          return <div style={{ display:'flex', flexWrap:'wrap', gap:4 }}>{names.map(n => <span key={n} className="badge badge-blue" style={{ fontSize:11 }}>{n}</span>)}</div>
        }
        return <span style={{ color:'var(--text2)' }}>{a.sport ? sportLabel(a.sport, a.sport_category, lang==='ar') : '—'}</span>
      }
      case 'classification':   return a.classification ? <span className="badge badge-blue">{a.classification}</span> : '—'
      case 'disability':            return <span style={{ color:'var(--text2)' }}>{tDis(a.disability) || '—'}</span>
      case 'statistics_disability': return <span style={{ color:'var(--text2)' }}>{tStatDis(a.statistics_disability) || '—'}</span>
      case 'nationality':      return <span style={{ color:'var(--text2)' }}>{tc(a.nationality) || '—'}</span>
      case 'gender':           return <span style={{ color:'var(--text2)' }}>{a.gender ? (lang==='ar' ? (a.gender==='Male'?'ذكر':'أنثى') : a.gender) : '—'}</span>
      case 'residency_status': return <span style={{ color:'var(--text2)' }}>{a.residency_status ? (lang==='ar' ? (RESIDENCY_AR[a.residency_status]||a.residency_status) : a.residency_status) : '—'}</span>
      case 'target_category':  return <span style={{ color:'var(--text2)' }}>{a.target_category ? targetCategoryLabel(a.target_category, lang) : '—'}</span>
      case 'dob':              return <span style={{ color:'var(--text2)' }}>{a.dob || '—'}</span>
      case 'age':              return <span style={{ color:'var(--text2)' }}>{calcAge(a.dob) ?? '—'}</span>
      case 'age_category':       return <span style={{ color:'var(--text2)' }}>{a.age_category || '—'}</span>
      case 'sport_age_category': return <span style={{ color:'var(--text2)' }}>{a.sport_age_category || '—'}</span>
      case 'coach_id': {
        const rows = athleteSportsByAthlete[a.id]
        if (rows?.length) {
          const seen = new Set()
          const coachChips = []
          for (const r of rows) {
            if (!r.coachId || seen.has(r.coachId)) continue
            seen.add(r.coachId)
            coachChips.push({ id: r.coachId, name: lang==='ar' && r.coachNameAr ? r.coachNameAr : (r.coachName || '—') })
          }
          if (coachChips.length === 0) return <span style={{ color:'var(--text3)' }}>—</span>
          return <div style={{ display:'flex', flexWrap:'wrap', gap:4 }}>{coachChips.map(c => <span key={c.id} className="badge badge-green" style={{ fontSize:11 }}>{c.name}</span>)}</div>
        }
        const coach = coaches.find(co => co.id === a.coach_id)
        if (!coach) return <span style={{ color:'var(--text3)' }}>—</span>
        return <span style={{ color:'var(--text2)' }}>{lang==='ar' && coach.name_ar ? coach.name_ar : coach.name}</span>
      }
      case 'status': {
        const STATUS_AR = {'Active':tx('status.active','Active'),'Inactive':tx('status.inactive','Inactive'),'Suspended':tx('status.suspended','Suspended'),'Under Medical Review':tx('status.underMedicalReview','Under Medical Review'),'Injured':tx('status.injured','Injured'),'Retired':tx('status.retired','Retired')}
        const sc = {Active:'badge-green',Inactive:'badge-gray',Suspended:'badge-red','Under Medical Review':'badge-amber',Injured:'badge-amber',Retired:'badge-gray'}
        return a.status ? <span className={`badge ${sc[effectiveStatus(a)]||'badge-gray'}`}>{STATUS_AR[effectiveStatus(a)]||effectiveStatus(a)}</span> : <span style={{ color:'var(--text3)' }}>—</span>
      }
      case 'medical_status': {
        const ms = a.medical_status || 'None'
        const msColor = ms === 'None' ? '#EE334E' : ms === 'Screening' ? '#009F6B' : '#0085C7'
        const msLabel = lang==='ar' ? {'None':'لا يوجد','Screening':'فحص','Medical Certificate':'شهادة طبية'}[ms]||ms : ms
        return <span style={{ padding:'2px 10px', borderRadius:20, fontSize:11, fontWeight:600, background:msColor+'20', color:msColor }}>{msLabel}</span>
      }
      case 'phone':            return <span style={{ color:'var(--text2)' }}>{a.phone || '—'}</span>
      case 'email':            return <span style={{ color:'var(--text2)', fontSize:12, wordBreak:'break-all' }}>{a.email || '—'}</span>
      case 'join_date':        return <span style={{ color:'var(--text2)' }}>{a.join_date || '—'}</span>
      case 'passport_number':  return <span style={{ color:'var(--text2)', fontFamily:'monospace', fontSize:12 }}>{a.passport_number || '—'}</span>
      case 'passport_expiry':  return <span style={{ color: expired(a.passport_expiry) ? '#dc2626' : 'var(--text2)' }}>{a.passport_expiry || '—'}{expired(a.passport_expiry) && <span style={{ marginLeft:4, fontSize:10, color:'#dc2626' }}>⚠</span>}</span>
      case 'id_number':        return <span style={{ color:'var(--text2)', fontFamily:'monospace', fontSize:12 }}>{a.id_number || '—'}</span>
      case 'id_expiry':        return <span style={{ color: expired(a.id_expiry) ? '#dc2626' : 'var(--text2)' }}>{a.id_expiry || '—'}{expired(a.id_expiry) && <span style={{ marginLeft:4, fontSize:10, color:'#dc2626' }}>⚠</span>}</span>
      case 'medals':           return <MedalDisplay gold={a.medals_gold} silver={a.medals_silver} bronze={a.medals_bronze} />
      case 'documents': {
        const ds = athleteDocStatus(a.id, documents, a)
        const cls = ds.key === 'complete' ? 'badge-green' : ds.key === 'missing' ? 'badge-amber' : 'badge-gray'
        const text = ds.key === 'complete'
          ? (lang==='ar' ? 'مكتمل' : 'Complete')
          : ds.key === 'missing'
            ? (lang==='ar' ? `${ds.missing} ناقص` : `${ds.missing} Missing`)
            : (lang==='ar' ? 'لا يوجد وثائق' : 'No Documents')
        return (
          <span className={`badge ${cls}`} style={{ cursor:'pointer' }}
            onClick={e => { e.stopPropagation(); setScrollToDocs(true); setSelected(a.id) }}>
            {text}
          </span>
        )
      }
      case 'missing_documents': {
        const ds = athleteDocStatus(a.id, documents, a)
        if (ds.key === 'complete') {
          return <span style={{ color:'var(--text3)' }}>—</span>
        }
        if (ds.key === 'none') {
          return (
            <span style={{ color:'#dc2626', fontSize:12, cursor:'pointer' }}
              onClick={e => { e.stopPropagation(); setScrollToDocs(true); setSelected(a.id) }}>
              {lang==='ar' ? 'جميع الوثائق مفقودة' : 'All documents are missing'}
            </span>
          )
        }
        return (
          <div style={{ display:'flex', flexDirection:'column', gap:2, cursor:'pointer' }}
            onClick={e => { e.stopPropagation(); setScrollToDocs(true); setSelected(a.id) }}>
            {ds.missingTypes.map(t => (
              <span key={t} style={{ display:'flex', alignItems:'center', gap:5, fontSize:12, color:'var(--text2)' }}>
                <i className="ti ti-x" style={{ color:'#dc2626', fontSize:13, flexShrink:0 }} />
                {lang==='ar' ? (DOC_TYPES_AR[t] || t) : t}
              </span>
            ))}
          </div>
        )
      }
      default: return '—'
    }
  }

  // Render editable cell in edit mode
  function renderEditCell(a, key) {
    switch(key) {
      case 'name':         return <input style={{ ...inlineInput, minWidth:140 }} value={getVal(a,'name')||''} onClick={e=>e.stopPropagation()} onChange={e=>setEdit(a.id,'name',e.target.value)} />
      case 'name_ar':      return <input style={{ ...inlineInput, direction:'rtl' }} value={getVal(a,'name_ar')||''} onClick={e=>e.stopPropagation()} onChange={e=>setEdit(a.id,'name_ar',e.target.value)} />
      case 'sport_category': return <select style={inlineSelect} value={getVal(a,'sport_category')||''} onClick={e=>e.stopPropagation()} onChange={e=>setEdit(a.id,'sport_category',e.target.value)}>
          <option value="">{tx('athletes.selectCategory','Select category')}</option>
          {SPORT_CATEGORIES.map(c => <option key={c} value={c}>{lang==='ar' ? (SPORT_CATEGORY_NAMES_AR[c]||c) : c}</option>)}
        </select>
      case 'sport':        return (
        <div style={{ position:'relative', display:'flex', alignItems:'center', gap:6 }} onClick={e=>e.stopPropagation()}>
          {(() => {
            // Canonical current selection: an explicit pending edit wins;
            // otherwise derive from the athlete's actual primary/sole
            // athlete_sports row — never the legacy name-only scalar.
            const hasPendingEdit = a.id in primarySportEdits
            const pending = primarySportEdits[a.id]
            const currentSports = getAthleteSports(a)
            const derivedRow = currentSports.find(r => r.isPrimary) || (currentSports.length === 1 ? currentSports[0] : null)
            const currentSportId = hasPendingEdit ? (pending?.sportId ?? '') : (derivedRow?.sportId ?? '')
            return (
              <select style={inlineSelect} value={currentSportId}
                onChange={e => {
                  const val = e.target.value
                  if (!val) { setPrimarySportEdits(prev => ({ ...prev, [a.id]: null })); return }
                  const s = sportsList.find(sp => sp.id === Number(val))
                  if (!s) return
                  setPrimarySportEdits(prev => ({ ...prev, [a.id]: { sportId: s.id, sportName: s.name, sportCategory: s.category } }))
                }}>
                <option value="">{tx('athletes.selectSport','Select sport')}</option>
                {/* Same live catalog (sportsList, from the sports table)
                    the + Sports popover already uses — never the
                    hardcoded SPORTS_BY_CATEGORY/SPORTS legacy string
                    lists, which have no stable id to save against. */}
                {Array.from(new Set(sportsList.map(s => s.category))).map(cat => (
                  <optgroup key={cat} label={lang==='ar' ? (SPORT_CATEGORY_NAMES_AR[cat]||cat) : cat}>
                    {sportsList.filter(s => s.category === cat).map(s => (
                      <option key={s.id} value={s.id}>{sportLabel(s.name, s.category, lang==='ar')}</option>
                    ))}
                  </optgroup>
                ))}
              </select>
            )
          })()}
          {(() => {
            const currentSports = getAthleteSports(a)
            const extraCount = currentSports.length
            return (
              <button type="button" onClick={()=>setMultiSportPopoverId(p => p===a.id ? null : a.id)}
                title={lang==='ar' ? 'إدارة رياضات متعددة' : 'Manage multiple sports'}
                style={{ display:'flex', alignItems:'center', gap:3, fontSize:11, fontWeight:600, color:'#0085C7', background:'#0085C715', border:'none', borderRadius:12, padding:'3px 8px', cursor:'pointer', whiteSpace:'nowrap', flexShrink:0 }}>
                <i className="ti ti-plus" style={{ fontSize:11 }} /> {extraCount > 0 ? extraCount : (lang==='ar' ? 'رياضات' : 'Sports')}
              </button>
            )
          })()}
          {multiSportPopoverId === a.id && (
            <div ref={multiSportPopoverRef} onClick={e=>e.stopPropagation()}
              style={{ position:'absolute', top:'calc(100% + 6px)', left:0, zIndex:300, width:260, maxHeight:320, overflowY:'auto', background:'var(--surface)', border:'1px solid var(--border)', borderRadius:10, boxShadow:'0 12px 32px rgba(0,0,0,.18)', padding:10 }}>
              <div style={{ display:'flex', alignItems:'center', justifyContent:'space-between', marginBottom:8 }}>
                <span style={{ fontSize:11.5, fontWeight:700, color:'var(--text3)', textTransform:'uppercase', letterSpacing:'.04em' }}>
                  {lang==='ar' ? 'رياضات هذا الرياضي' : "This athlete's sports"}
                </span>
                <button type="button" onClick={()=>setMultiSportPopoverId(null)}
                  style={{ background:'none', border:'none', color:'var(--text3)', cursor:'pointer', fontSize:15, lineHeight:1, padding:2 }}>✕</button>
              </div>
              {/* Grouped straight from the real sports catalog (sportsList,
                  fetched from the DB) — not the hardcoded SPORTS_BY_CATEGORY
                  constant, which can drift out of sync with what's actually
                  in the database and silently fail to resolve at save
                  time. Every checkbox here always maps to a real sports.id. */}
              {Array.from(new Set(sportsList.map(s => s.category))).map(cat => (
                <div key={cat} style={{ marginBottom:8 }}>
                  <div style={{ fontSize:10.5, fontWeight:600, color:'var(--text3)', marginBottom:3 }}>{lang==='ar' ? (SPORT_CATEGORY_NAMES_AR[cat]||cat) : cat}</div>
                  {sportsList.filter(s => s.category === cat).map(s => {
                    const currentSports = getAthleteSports(a)
                    const row = currentSports.find(r => r.sportId === s.id)
                    return (
                      <div key={s.id} style={{ display:'flex', flexDirection:'column', gap:2, marginBottom:2 }}>
                        <label style={{ display:'flex', alignItems:'center', gap:7, fontSize:12.5, padding:'3px 2px', cursor:'pointer' }}>
                          <input type="checkbox" checked={!!row} onChange={()=>toggleAthleteSport(a, s)} />
                          {sportLabel(s.name, cat, lang==='ar')}
                        </label>
                        {row && (
                          <select style={{ ...inlineSelect, marginInlineStart:20, fontSize:11, padding:'3px 6px' }}
                            value={row.coachId || ''} onChange={e=>setAthleteSportCoach(a, s.id, e.target.value ? parseInt(e.target.value) : null)}>
                            <option value="">{lang==='ar' ? 'بدون مدرب' : 'No coach'}</option>
                            {coaches.map(c => <option key={c.id} value={c.id}>{lang==='ar' && c.name_ar ? c.name_ar : c.name}</option>)}
                          </select>
                        )}
                      </div>
                    )
                  })}
                </div>
              ))}
              <button type="button" onClick={()=>setMultiSportPopoverId(null)} className="btn btn-blue" style={{ width:'100%', marginTop:6, fontSize:12, padding:'6px' }}>
                {lang==='ar' ? 'تم' : 'Done'}
              </button>
            </div>
          )}
        </div>
      )
      case 'classification': return <input style={{ ...inlineInput, width:100 }} value={getVal(a,'classification')||''} onClick={e=>e.stopPropagation()} onChange={e=>setEdit(a.id,'classification',e.target.value)} />
      case 'disability':            return <input style={inlineInput} value={getVal(a,'disability')||''} onClick={e=>e.stopPropagation()} onChange={e=>setEdit(a.id,'disability',e.target.value)} />
      case 'statistics_disability': return (
        <select style={inlineInput} value={getVal(a,'statistics_disability')||''} onClick={e=>e.stopPropagation()} onChange={e=>setEdit(a.id,'statistics_disability',e.target.value||null)}>
          <option value="">—</option>
          {STATS_DIS_OPTIONS.map(o => <option key={o} value={o}>{tStatDis(o)}</option>)}
        </select>
      )
      case 'nationality':  return <input style={{ ...inlineInput, width:100 }} value={getVal(a,'nationality')||''} onClick={e=>e.stopPropagation()} onChange={e=>setEdit(a.id,'nationality',e.target.value)} />
      case 'gender':       return <select style={inlineSelect} value={getVal(a,'gender')||''} onClick={e=>e.stopPropagation()} onChange={e=>setEdit(a.id,'gender',e.target.value)}>{['','Male','Female'].map(s=><option key={s} value={s}>{s||'—'}</option>)}</select>
      case 'residency_status': return <select style={inlineSelect} value={getVal(a,'residency_status')||''} onClick={e=>e.stopPropagation()} onChange={e=>setEdit(a.id,'residency_status',e.target.value)}>{['','Qatari Male','Qatari Female','Resident Male','Resident Female','Professional Male','Professional Female','Born in Qatar','Qatari Mother'].map(s=><option key={s} value={s}>{s||'—'}</option>)}</select>
      case 'target_category':  return <select style={inlineSelect} value={getVal(a,'target_category')||''} onClick={e=>e.stopPropagation()} onChange={e=>setEdit(a.id,'target_category',e.target.value || null)}>{['', ...TARGET_CATEGORY_OPTIONS].map(s=><option key={s} value={s}>{s ? targetCategoryLabel(s, lang) : '—'}</option>)}</select>
      case 'dob':          return <input style={inlineInput} type="date" value={getVal(a,'dob')||''} onClick={e=>e.stopPropagation()} onChange={e=>setEdit(a.id,'dob',e.target.value)} />
      case 'age':          return renderCell(a, key) // read-only: computed live from dob, not stored
      case 'age_category': return renderCell(a, key) // read-only: auto-computed from dob by a DB trigger
      case 'sport_age_category': return renderCell(a, key) // read-only: auto-computed from dob + gender
      case 'coach_id':     return <select style={inlineSelect} value={getVal(a,'coach_id')||''} onClick={e=>e.stopPropagation()} onChange={e=>setEdit(a.id,'coach_id',e.target.value?parseInt(e.target.value):null)}><option value="">Unassigned</option>{coaches.map(c=><option key={c.id} value={c.id}>{c.name}</option>)}</select>
      case 'status':       return <select style={inlineSelect} value={getVal(a,'status')||''} onClick={e=>e.stopPropagation()} onChange={e=>setEdit(a.id,'status',e.target.value)}>{['','Active','On Leave','In Competition','In Training Camp','Inactive','Injured','Under Medical Review','Suspended','Retired'].map(s=><option key={s} value={s}>{s||'— None —'}</option>)}</select>
      case 'medical_status': return <input style={inlineInput} value={getVal(a,'medical_status')||''} onClick={e=>e.stopPropagation()} onChange={e=>setEdit(a.id,'medical_status',e.target.value)} />
      case 'phone':        return <input style={inlineInput} value={getVal(a,'phone')||''} onClick={e=>e.stopPropagation()} onChange={e=>setEdit(a.id,'phone',e.target.value)} />
      case 'email':        return <input style={inlineInput} type="email" value={getVal(a,'email')||''} onClick={e=>e.stopPropagation()} onChange={e=>setEdit(a.id,'email',e.target.value)} />
      case 'join_date':    return <input style={inlineInput} type="date" value={getVal(a,'join_date')||''} onClick={e=>e.stopPropagation()} onChange={e=>setEdit(a.id,'join_date',e.target.value)} />
      case 'passport_number': return <input style={inlineInput} value={getVal(a,'passport_number')||''} onClick={e=>e.stopPropagation()} onChange={e=>setEdit(a.id,'passport_number',e.target.value)} />
      case 'passport_expiry': return <input style={inlineInput} type="date" value={getVal(a,'passport_expiry')||''} onClick={e=>e.stopPropagation()} onChange={e=>setEdit(a.id,'passport_expiry',e.target.value)} />
      case 'id_number':    return <input style={inlineInput} value={getVal(a,'id_number')||''} onClick={e=>e.stopPropagation()} onChange={e=>setEdit(a.id,'id_number',e.target.value)} />
      case 'id_expiry':    return <input style={inlineInput} type="date" value={getVal(a,'id_expiry')||''} onClick={e=>e.stopPropagation()} onChange={e=>setEdit(a.id,'id_expiry',e.target.value)} />
      case 'qss_number':   return <input style={inlineInput} value={getVal(a,'qss_number')||''} onClick={e=>e.stopPropagation()} onChange={e=>setEdit(a.id,'qss_number',e.target.value)} />
      case 'career_profile': return <input style={inlineInput} value={getVal(a,'career_profile')||''} onClick={e=>e.stopPropagation()} onChange={e=>setEdit(a.id,'career_profile',e.target.value)} />
      // read-only in edit mode
      case 'medals': return renderCell(a, key)
      default:       return renderCell(a, key)
    }
  }

  // Admin PDF preview page — dedicated in-app view (not an immediate
  // download), reusing the exact same layout/CSS as the Event and
  // submission PDF previews. A genuine early return (not an overlay kept
  // above a still-mounted selector) — the export selector has already
  // been closed by this point (onExportFinal below does that); "Back"
  // here intentionally ends the export session and returns to the normal
  // Athletes page.
  if (pdfListPreview) {
    return (
      <div className="pdf-preview-page">
        <div className="pdf-preview-toolbar">
          <button className="action-btn action-btn-edit pdf-preview-back" onClick={closePdfListPreview}>
            <i className="ti ti-arrow-left"/> {lang==='ar'?'← العودة':'← Back'}
          </button>
          <div className="pdf-preview-title">{pdfListPreview.filename}</div>
          <div className="pdf-preview-actions">
            <button className="action-btn action-btn-edit" onClick={()=>{
              const iframe = document.createElement('iframe')
              iframe.style.display = 'none'
              iframe.src = pdfListPreview.url
              document.body.appendChild(iframe)
              iframe.onload = () => {
                iframe.contentWindow.focus()
                iframe.contentWindow.print()
              }
            }}>
              <i className="ti ti-printer"/> {lang==='ar'?'طباعة':'Print'}
            </button>
            <button className="btn btn-blue" onClick={()=>{
              const a = document.createElement('a')
              a.href = pdfListPreview.url
              a.download = pdfListPreview.filename
              a.click()
            }}>
              <i className="ti ti-download"/> {lang==='ar'?'تنزيل PDF':'Download PDF'}
            </button>
          </div>
        </div>
        <div className="pdf-preview-frame-wrap">
          <PdfCanvasPreview blob={pdfListPreview.blob} className="pdf-preview-frame" style={{ background: '#525659' }} />
        </div>
      </div>
    )
  }

  return (
    <div>
      {form && <FormModal type="athlete" record={null} coaches={coaches} sportsList={sportsList} onSave={handleSave} onClose={() => setForm(null)} />}
      {pendingStatusSave && (
        <StatusScopeModal
          roles={pendingStatusSave.roles}
          currentRoleType="athlete"
          lang={lang}
          onConfirm={(types) => applyStatusToRolesAthlete(types, pendingStatusSave)}
          onCancel={() => setPendingStatusSave(null)}
        />
      )}
      {bulkOpen && canEdit(profile) && (
        <BulkImportDocsModal
          athletes={athletes}
          documents={documents || []}
          lang={lang}
          profile={profile}
          onClose={() => setBulkOpen(false)}
          onDone={onRefresh}
        />
      )}
      {bulkExportOpen && canEdit(profile) && (
        <BulkExportDocsModal
          athletes={athletes.filter(a => selectedIds.has(a.id))}
          documents={documents || []}
          lang={lang}
          onClose={() => { setBulkExportOpen(false); setExportSelectMode(false); setSelectedIds(new Set()) }}
        />
      )}

      <div className="page-header">
        <div><div className="page-title">{pageTitle || tx('pages.athletes','Athletes')}</div><div className="page-sub">{list.length} of {athletes.length} {tx('pages.athletes','athletes')}</div></div>
        <div style={{ display:'flex', gap:8, flexWrap:'wrap', alignItems:'center' }}>
          {!editMode && (
            <div ref={exportMenuRef} style={{ position:'relative' }}>
              <button className="btn btn-blue" aria-haspopup="menu" aria-expanded={exportMenuOpen} onClick={() => setExportMenuOpen(o => !o)}>
                <i className="ti ti-download" /> {tx('actions.export','Export')} <i className={`ti ti-chevron-${exportMenuOpen ? 'up' : 'down'}`} style={{ fontSize:14 }} />
              </button>
              {exportMenuOpen && (
                <div role="menu" style={{ position:'absolute', top:'calc(100% + 6px)', insetInlineEnd:0, zIndex:1000, display:'flex', flexDirection:'column', gap:8, padding:8, minWidth:170, background:'var(--surface)', border:'1px solid var(--border)', borderRadius:12, boxShadow:'0 8px 24px rgba(0,0,0,.15)' }}>
                  <button className="btn" style={{ background:'#009F6B', justifyContent:'center' }} onClick={() => { setExportMenuOpen(false); exportExcel(list, coaches, documents||[], visibleCols, ALL_COLS, lang, athleteSportsByAthlete) }}>
                    <i className="ti ti-table-export" /> {tx('actions.exportExcel','Export Excel')}
                  </button>
                  <button className="btn" style={{ background:'#c0392b', justifyContent:'center' }} disabled={pdfExporting}
                    onClick={() => { setExportMenuOpen(false); setShowExportSelector(true) }}>
                    <i className="ti ti-file-type-pdf" /> {pdfExporting ? tx('actions.exporting','Exporting...') : tx('actions.exportPdf','Export PDF')}
                  </button>
                </div>
              )}
            </div>
          )}
          {showExportSelector && (
            <AthleteExportSelector
              allAthletes={athletes}
              allCols={ALL_COLS}
              visibleColKeys={visibleCols}
              coaches={coaches}
              sportsList={sportsList}
              initialSelectedIds={list.map(a => a.id)}
              ar={lang === 'ar'}
              tx={tx}
              title={lang==='ar' ? 'اختر الرياضيين للتصدير' : 'Select Athletes to Export'}
              exportLabelPrefix={lang==='ar' ? 'تصدير' : 'Export'}
              onClose={() => setShowExportSelector(false)}
              onGeneratePreview={async (selectedAthletes) => {
                // Stage 1 (small in-modal preview) — builds the PDF from
                // the CURRENT temporary selection/overrides and returns it
                // to the selector; does not touch this page's own state or
                // close anything, since the person may still go back and
                // keep editing.
                const arNow = lang === 'ar'
                const parts = activeFilters.map(f => `${f.label}: ${f.value}`)
                const baseSummary = parts.length ? parts.join('  •  ') : (arNow ? 'كل الرياضيين' : 'All athletes')
                const filterSummaryText = selectedAthletes.length === list.length
                  ? baseSummary
                  : (arNow ? `${selectedAthletes.length} رياضي محدد يدوياً` : `${selectedAthletes.length} manually selected athletes`)
                return previewAthletesListPdf(selectedAthletes, coaches, documents||[], visibleCols, ALL_COLS, lang, athleteSportsByAthlete, filterSummaryText)
              }}
              onExportFinal={(preview) => {
                // Stage 2 — commits to the final full-screen preview using
                // the EXACT SAME already-generated blob from stage 1
                // (never regenerated), then ends the export session: the
                // selector closes, matching "Export PDF means the user has
                // committed to the final preview stage."
                setPdfListPreview(preview)
                setShowExportSelector(false)
              }}
            />
          )}
          {/* Ministry Statistics button removed from this page per spec — the
              generateStatisticsReport() logic (imported above) and the
              generatingReport state are left in place, dormant, for a future
              dedicated Reports & Statistics page to call directly. */}

          {/* COLUMN PICKER — hidden for Coach/Employee restricted view (fixed column set) */}
          {!editMode && !restrictedView && (
            <div style={{ position:'relative' }} ref={colPickerRef}>
              <button className="action-btn action-btn-edit" style={{ padding:'8px 14px', fontSize:13 }} onClick={() => setColPickerOpen(o => !o)}>
                <i className="ti ti-columns" /> {lang==='ar' ? 'أعمدة' : 'Columns'} {visibleCols.length !== ALL_COLS.length && `(${visibleCols.length})`}
              </button>
              {colPickerOpen && (() => {
                const COL_GROUPS = [
                  { label: lang==='ar' ? 'الهوية' : 'Identity', keys: lang==='ar' ? ['name_ar','name','qss_number','id_number','career_profile'] : ['name','name_ar','qss_number','id_number','career_profile'] },
                  { label: lang==='ar' ? 'الرياضة' : 'Sport', keys: ['sport_category','sport','classification','disability','statistics_disability','coach_id'] },
                  { label: lang==='ar' ? 'شخصي' : 'Personal', keys: ['nationality','gender','dob','age','age_category','sport_age_category','residency_status','target_category','phone','email'] },
                  { label: lang==='ar' ? 'الحالة' : 'Status', keys: ['status','medical_status','join_date'] },
                  { label: lang==='ar' ? 'الوثائق' : 'Documents', keys: ['passport_number','passport_expiry','id_expiry','documents','missing_documents'] },
                  { label: lang==='ar' ? 'الأداء' : 'Performance', keys: ['medals'] },
                ]
                return (
                  <div style={{ position:'absolute', top:'calc(100% + 6px)', right:0, background:'var(--surface)', border:'1px solid var(--border)', borderRadius:12, zIndex:200, boxShadow:'0 8px 24px rgba(0,0,0,.12)', minWidth:220, maxHeight:420, display:'flex', flexDirection:'column', overflow:'hidden' }}>
                    {/* All / Default / None — fixed at the top, always
                        visible without scrolling, stays put while the
                        column list below scrolls. */}
                    <div style={{ padding:'10px 12px 8px', borderBottom:'1px solid var(--border)', display:'flex', gap:6, flexWrap:'wrap', flexShrink:0 }}>
                      <button onClick={() => setVisibleCols(ALL_COLS.map(c=>c.key))} style={{ flex:1, padding:'5px', fontSize:11, background:'var(--surface2)', border:'1px solid var(--border)', borderRadius:7, cursor:'pointer', color:'var(--text2)' }}>{tx('filters.all','All')}</button>
                      <button onClick={() => setVisibleCols(
                        profile?.role === 'coach'
                          ? COACH_DEFAULT_COLS
                          : ALL_COLS.filter(c=>c.default).map(c=>c.key)
                      )} style={{ flex:1, padding:'5px', fontSize:11, background:'var(--surface2)', border:'1px solid var(--border)', borderRadius:7, cursor:'pointer', color:'var(--text2)' }}>{tx('filters.default','Default')}</button>
                      <button onClick={() => setVisibleCols([primaryNameKey])} style={{ flex:1, padding:'5px', fontSize:11, background:'#fef2f2', border:'1px solid #fca5a5', borderRadius:7, cursor:'pointer', color:'#dc2626' }}>{tx('filters.none','None')}</button>
                    </div>
                    <div style={{ overflowY:'auto', padding:'8px 4px' }}>
                      {COL_GROUPS.map(group => (
                        <div key={group.label}>
                          <div style={{ fontSize:10.5, fontWeight:700, color:'var(--text3)', textTransform:'uppercase', letterSpacing:'.06em', padding:'8px 12px 4px' }}>{group.label}</div>
                          {group.keys.map(key => {
                            const col = ALL_COLS.find(c => c.key === key)
                            if (!col) return null
                            return (
                              <label key={col.key} style={{ display:'flex', alignItems:'center', gap:10, padding:'6px 12px', cursor:col.key===primaryNameKey?'not-allowed':'pointer', borderRadius:8 }}>
                                <input type="checkbox" checked={isVisible(col.key)} disabled={col.key===primaryNameKey} onChange={() => toggleCol(col.key)}
                                  style={{ width:14, height:14, cursor:col.key===primaryNameKey?'not-allowed':'pointer', accentColor:'#0085C7' }} />
                                <span style={{ fontSize:13, color:col.key===primaryNameKey?'var(--text3)':'var(--text)' }}>{col.label}</span>
                                {col.key===primaryNameKey && <span style={{ fontSize:10, color:'var(--text3)', marginLeft:'auto' }}>{tx('filters.always','always')}</span>}
                              </label>
                            )
                          })}
                        </div>
                      ))}
                    </div>
                  </div>
                )
              })()}
            </div>
          )}

          {canEdit(profile) && !editMode && (
            <button className="action-btn action-btn-edit" style={{ padding:'8px 14px', fontSize:13 }} onClick={startEdit}>
              <i className="ti ti-table-options" /> {tx('actions.editList','Edit list')}
            </button>
          )}
          {editMode && (
            <>
              <button className="btn-cancel" onClick={cancelEdit} style={{ padding:'8px 14px' }}>Cancel</button>
              <button className="btn btn-blue" onClick={saveAllEdits} disabled={savingAll || (Object.keys(edits).length === 0 && Object.keys(multiSportEdits).length === 0 && Object.keys(primarySportEdits).length === 0)}>
                {savingAll
                  ? <><div style={{ width:14, height:14, border:'2px solid rgba(255,255,255,.4)', borderTopColor:'#fff', borderRadius:'50%', animation:'spin .7s linear infinite' }} /> Saving…</>
                  : <><i className="ti ti-device-floppy" /> Save {changedCount > 0 ? `${changedCount} change${changedCount>1?'s':''}` : 'all'}</>
                }
              </button>
            </>
          )}
          {canEdit(profile) && !editMode && (
            <button className="action-btn action-btn-edit" style={{ padding:'8px 14px', fontSize:13 }} onClick={() => setBulkOpen(true)}>
              <i className="ti ti-file-upload" /> {lang==='ar' ? 'رفع مستندات' : 'Upload Documents'}
            </button>
          )}
          {/* Export Documents button removed from this page per spec. The
              BulkExportDocsModal component, selection checkboxes, and
              underlying export logic remain in this file, dormant (never
              triggered since exportSelectMode can no longer be set to true
              from here), for a future Reports & Statistics page to surface. */}
          {canEdit(profile) && !editMode && (
            <button className="btn btn-blue" onClick={() => setForm('new')}><i className="ti ti-plus" /> {tx('athletes.addAthlete','Add athlete')}</button>
          )}
        </div>
      </div>

      {editMode && (
        <div style={{ display:'flex', alignItems:'center', gap:8, padding:'10px 14px', background:'#e8f3fb', border:'1px solid #bdd8f0', borderRadius:10, marginBottom:14, fontSize:13 }}>
          <i className="ti ti-pencil" style={{ color:'#0085C7', fontSize:16 }} />
          <span style={{ color:'#1565a0' }}><strong>{tx('athletes.editMode','Edit mode on')}</strong> — {tx('athletes.editModeDesc','click any cell to edit.')}</span>
          {changedCount > 0 && <span style={{ marginLeft:'auto', background:'#0085C7', color:'#fff', padding:'2px 10px', borderRadius:20, fontSize:12, fontWeight:600 }}>{changedCount} unsaved change{changedCount>1?'s':''}</span>}
        </div>
      )}

      <div className="filters">
        <div className="search-wrap"><i className="ti ti-search" /><input placeholder={tx('athletes.searchAthletes','Search athletes, IDs, sport, coach, nationality…')} value={search} onChange={e => setSearch(e.target.value)} /></div>
        {activeFilterCount > 0 && (
          <div style={{ position:'relative' }} ref={activeFiltersRef}>
            <button
              type="button"
              onClick={() => setActiveFiltersOpen(v => !v)}
              style={{ display:'flex', alignItems:'center', gap:5, fontSize:11, fontWeight:600, color:'#0085C7', background:'#0085C715', border:'none', padding:'4px 10px', borderRadius:20, whiteSpace:'nowrap', cursor:'pointer' }}>
              {activeFilterCount} {lang==='ar' ? 'فلتر نشط' : activeFilterCount === 1 ? 'active filter' : 'active filters'}
              <i className="ti ti-chevron-down" style={{ fontSize:12 }} />
            </button>
            {activeFiltersOpen && (
              <div style={{ position:'absolute', top:'calc(100% + 6px)', [lang==='ar'?'right':'left']:0, zIndex:200, minWidth:260, maxWidth:340, background:'var(--surface)', border:'1px solid var(--border)', borderRadius:10, boxShadow:'0 8px 24px rgba(0,0,0,.15)', overflow:'hidden' }}>
                <div style={{ padding:'10px 14px', borderBottom:'1px solid var(--border)', fontSize:12, fontWeight:600, color:'var(--text)' }}>
                  {lang==='ar' ? `الفلاتر النشطة (${activeFilterCount})` : `Active filters (${activeFilterCount})`}
                </div>
                <div style={{ maxHeight:280, overflowY:'auto' }}>
                  {activeFilters.map(f => (
                    <div key={f.key} style={{ display:'flex', alignItems:'center', gap:8, padding:'8px 14px', fontSize:12, borderBottom:'1px solid var(--border)' }}>
                      <div style={{ flex:1, minWidth:0 }}>
                        <div style={{ color:'var(--text3)', fontSize:10.5 }}>{f.label}</div>
                        <div style={{ color:'var(--text)', fontWeight:500, overflow:'hidden', textOverflow:'ellipsis', whiteSpace:'nowrap' }}>{f.value}</div>
                      </div>
                      <button
                        type="button"
                        onClick={f.clear}
                        title={lang==='ar' ? 'إزالة' : 'Remove'}
                        style={{ flexShrink:0, display:'flex', alignItems:'center', justifyContent:'center', width:22, height:22, borderRadius:6, border:'1px solid var(--border)', background:'var(--surface)', color:'var(--text2)', cursor:'pointer' }}>
                        <i className="ti ti-x" style={{ fontSize:11 }} />
                      </button>
                    </div>
                  ))}
                </div>
                <button
                  type="button"
                  onClick={() => { resetFilters(); setActiveFiltersOpen(false) }}
                  style={{ display:'flex', alignItems:'center', justifyContent:'center', gap:5, width:'100%', padding:'9px 14px', border:'none', borderTop:'1px solid var(--border)', background:'#fef2f2', color:'#dc2626', fontSize:12, fontWeight:600, cursor:'pointer' }}>
                  <i className="ti ti-x" style={{ fontSize:12 }} /> {tx('actions.resetFilters','Reset filters')}
                </button>
              </div>
            )}
          </div>
        )}
        {hasActiveFilters && (
          <button onClick={resetFilters}
            style={{ display:'flex', alignItems:'center', gap:5, padding:'8px 12px', borderRadius:9, border:'1px solid #fca5a5', background:'#fef2f2', color:'#dc2626', fontSize:12, cursor:'pointer', fontFamily:'DM Sans, sans-serif', whiteSpace:'nowrap' }}>
            <i className="ti ti-x" style={{ fontSize:13 }} /> {tx('actions.resetFilters','Reset filters')}
          </button>
        )}
      </div>

      <div className="tbl-wrap tbl-wrap-sticky">
        <table>
          <thead>
            <tr ref={headerRowRef}>
              {canEdit(profile) && !editMode && exportSelectMode && (
                <th style={{ width:32, position:'sticky', top:0, zIndex:22, background:'var(--surface)' }}>
                  <input type="checkbox"
                    checked={list.length > 0 && list.every(a => selectedIds.has(a.id))}
                    onChange={e => {
                      setSelectedIds(prev => {
                        const next = new Set(prev)
                        if (e.target.checked) list.forEach(a => next.add(a.id))
                        else list.forEach(a => next.delete(a.id))
                        return next
                      })
                    }} />
                </th>
              )}
              {ALL_COLS.filter(c => isVisible(c.key)).map((c, i) => {
                const isSortable = ['name','name_ar','qss_number','id_number','career_profile','sport_category','sport','classification','disability','statistics_disability','nationality','gender','dob','age','age_category','sport_age_category','residency_status','target_category','coach_id','status','medical_status','phone','email','join_date','passport_number','passport_expiry','id_expiry','medals','documents','missing_documents'].includes(c.key)
                const isAsc  = sort === `${c.key}-asc`
                const isDesc = sort === `${c.key}-desc`
                const active = isAsc || isDesc
                // The Athlete column (always first, always visible) stays
                // pinned during horizontal scroll too — sticky on both axes
                // at once, with its own solid background and a right-edge
                // separator so it doesn't visually merge into whatever
                // scrolls underneath it.
                const isFirstCol = i === 0 && c.key === 'name'
                return (
                  <th key={c.key}
                    onClick={() => isSortable && (isAsc ? setSort(`${c.key}-desc`) : setSort(`${c.key}-asc`))}
                    style={{
                      cursor: isSortable ? 'pointer' : 'default', userSelect:'none', whiteSpace:'nowrap',
                      position:'sticky', top:0, zIndex: isFirstCol ? 23 : 21, background:'var(--surface)',
                      ...(isFirstCol ? (lang==='ar'
                        ? { right:0, minWidth:STICKY_NAME_COL_WIDTH, boxShadow:'-2px 0 4px rgba(0,0,0,.06)' }
                        : { left:0, minWidth:STICKY_NAME_COL_WIDTH, boxShadow:'2px 0 4px rgba(0,0,0,.06)' }
                      ) : {}),
                    }}>
                    <div style={{ display:'flex', alignItems:'center', gap:4 }}>
                      {c.label}
                      {isSortable && (
                        <span style={{ fontSize:9, color: active ? '#0085C7' : '#ccc' }}>
                          {isAsc ? '▲' : isDesc ? '▼' : '▲▼'}
                        </span>
                      )}
                    </div>
                  </th>
                )
              })}
              {!editMode && <th style={{ position:'sticky', top:0, zIndex:21, background:'var(--surface)' }} />}
              {editMode && <th style={{ color:'#0085C7', position:'sticky', top:0, zIndex:21, background:'var(--surface)' }}>Changed</th>}
            </tr>
            {/* INLINE FILTER ROW — sticks directly beneath the column-header
                row, at the row's actual measured height (headerRowHeight),
                so it can't overlap or gap depending on font/zoom. */}
            {!editMode && (
              <tr style={{ background:'#f8f9fb' }}>
                {canEdit(profile) && !editMode && exportSelectMode && <th style={{ position:'sticky', top:headerRowHeight, zIndex:22, background:'#f8f9fb' }} />}
                {ALL_COLS.filter(col => isVisible(col.key)).map(col => {
                  const activeCategories = colFilters.sport_category || []
                  const sportsForFilter = activeCategories.length > 0
                    ? [...new Set(activeCategories.flatMap(cat => SPORTS_BY_CATEGORY[cat] || []))]
                    : sports.filter(s => s !== 'All sports')
                  // Real values only — "Blank" is appended separately below
                  // as just another selectable value in the checkbox list.
                  const rawOpts = {
                    sport_category: SPORT_CATEGORIES,
                    sport:          sportsForFilter.length ? [...new Set(sportsForFilter)] : [],
                    gender:         ['Male','Female'],
                    nationality:    [...new Set(athletes.map(a => a.nationality).filter(Boolean))].sort(),
                    coach_id:       coaches.map(co => co.name),
                    disability:            [...new Set(athletes.map(a => a.disability).filter(Boolean))],
                    statistics_disability: STATS_DIS_OPTIONS,
                    age_category:         ['Under 5', '5 - 9', '10 - 14', '15 - 19', '20 - 24', '25 - 29', '30 - 34', '35 - 39', '40 - 44', '45 - 49', '50 - 54', '55 - 59', '60 - 64', '65+'],
                    sport_age_category:   ['براعم (10-8) سنوات', 'اشبال (13-11) سنة', 'شبلات (13-11) سنة', 'ناشئين (17-14) سنة', 'ناشئات (17-14) سنة', 'شباب (20-17) سنة', 'شابات (20-17) سنة', 'رجال (20) سنة فما فوق', 'سيدات (20) سنة فما فوق'],
                    target_category:      TARGET_CATEGORY_OPTIONS,
                  }
                  // status/medical_status/documents keep no "Blank" (never
                  // truly null — status defaults to Active, medical_status's
                  // "None" already IS the blank state, documents is derived).
                  const NO_BLANK = new Set(['status', 'medical_status', 'documents'])
                  const opts = rawOpts[col.key]
                  const hasStatusOpts = col.key === 'status'
                  const hasMedicalOpts = col.key === 'medical_status'
                  const hasDocOpts = col.key === 'documents'
                  if (!opts && !hasStatusOpts && !hasMedicalOpts && !hasDocOpts) return (
                    <th key={col.key}
                      style={{
                        position:'sticky', top:headerRowHeight, zIndex: col.key==='name' ? 22 : 20, background:'#f8f9fb',
                        ...(col.key==='name' ? (lang==='ar'
                          ? { right:0, minWidth:STICKY_NAME_COL_WIDTH, boxShadow:'-2px 0 4px rgba(0,0,0,.06)' }
                          : { left:0, minWidth:STICKY_NAME_COL_WIDTH, boxShadow:'2px 0 4px rgba(0,0,0,.06)' }
                        ) : {}),
                      }} />
                  )

                  const allLabel = lang==='ar' ? 'الكل' : 'All'
                  const blankLabel = lang==='ar' ? 'فارغ' : 'Blank'
                  const LABEL_FNS = {
                    sport:       s => sportLabel(s, null, lang==='ar'),
                    status:      s => ({ 'Active':tx('status.active','Active'), 'On Leave':lang==='ar'?'في إجازة':'On Leave', 'In Competition':lang==='ar'?'في منافسة':'In Competition', 'In Training Camp':lang==='ar'?'في معسكر تدريبي':'In Training Camp', 'Inactive':tx('status.inactive','Inactive'), 'Injured':lang==='ar'?'مصاب':'Injured', 'Under Medical Review':lang==='ar'?'تحت المراجعة الطبية':'Under Medical Review', 'Suspended':lang==='ar'?'موقوف':'Suspended', 'Retired':lang==='ar'?'متقاعد':'Retired' }[s] || s),
                    gender:      s => ({ 'Male':tx('form.male','Male'), 'Female':tx('form.female','Female') }[s] || s),
                    nationality: s => tc(s),
                    disability:  s => (lang==='ar' ? (tDis(s)||s) : s),
                    statistics_disability: s => tStatDis(s),
                    coach_id:    s => (coaches.find(c => c.name === s)?.[lang==='ar' ? 'name_ar' : 'name'] || s),
                    sport_category: s => (lang==='ar' ? (SPORT_CATEGORY_NAMES_AR[s]||s) : s),
                    medical_status: s => ({ 'None': lang==='ar'?'بدون':'None', 'Screening': lang==='ar'?'الفحص':'Screening', 'Medical Certificate': lang==='ar'?'شهادة طبية':'Medical Certificate' }[s] || s),
                    documents: s => ({ 'Complete': lang==='ar'?'مكتمل':'Complete', 'Missing': lang==='ar'?'ناقص':'Missing Documents', 'None': lang==='ar'?'لا يوجد وثائق':'No Documents' }[s] || s),
                    target_category: s => targetCategoryLabel(s, lang),
                  }
                  const labelFn = LABEL_FNS[col.key] || (s => s)
                  const rawList = hasStatusOpts
                    ? ['Active','On Leave','In Competition','In Training Camp','Inactive','Injured','Under Medical Review','Suspended','Retired']
                    : hasMedicalOpts
                    ? ['None','Screening','Medical Certificate']
                    : hasDocOpts
                    ? ['Complete','Missing','None']
                    : (opts || [])
                  const dropdownOptions = [
                    ...rawList.map(v => ({ value: v, label: labelFn(v) })),
                    ...(NO_BLANK.has(col.key) ? [] : [{ value: 'Blank', label: blankLabel }]),
                  ]
                  const filterKey = col.key === 'coach_id' ? 'coachName' : col.key
                  const selectedValues = colFilters[filterKey] || []

                  // Field getter + option-match rule per column, reused by
                  // computeOptionCounts to build each dropdown's counts —
                  // mirrors exactly what passesAthleteFilters/matchMulti
                  // already do for that column, just inverted into a
                  // per-value tally instead of a single boolean.
                  const FIELD_GETTERS = {
                    sport_category: a => a.sport_category,
                    sport: a => a.sport,
                    status: a => effectiveStatus(a),
                    gender: a => a.gender,
                    nationality: a => a.nationality,
                    disability: a => a.disability,
                    statistics_disability: a => a.statistics_disability,
                    age_category: a => a.age_category,
                    sport_age_category: a => a.sport_age_category,
                    medical_status: a => a.medical_status,
                    coach_id: a => coaches.find(c => c.id === a.coach_id)?.name,
                    documents: a => athleteDocStatus(a.id, documents, a).key,
                  }
                  const MATCH_RULES = {
                    medical_status: (fieldVal, optionVal) => optionVal === 'None' ? (!fieldVal || fieldVal === 'None') : fieldVal === optionVal,
                    coach_id: (fieldVal, optionVal) => optionVal === 'Blank' ? !fieldVal : fieldVal === optionVal,
                    documents: (fieldVal, optionVal) => optionVal === 'Complete' ? fieldVal === 'complete' : optionVal === 'Missing' ? fieldVal === 'missing' : optionVal === 'None' ? fieldVal === 'none' : false,
                  }
                  const defaultMatch = (fieldVal, optionVal) => optionVal === 'Blank' ? !fieldVal : fieldVal === optionVal
                  const getCount = computeOptionCounts(filterKey === 'coachName' ? 'coachName' : col.key, FIELD_GETTERS[col.key] || (() => undefined), MATCH_RULES[col.key] || defaultMatch)
                  const filterCounts = FIELD_GETTERS[col.key]
                    ? dropdownOptions.reduce((acc, o) => { acc[o.value] = getCount(o.value); return acc }, {})
                    : null

                  return (
                    <th key={col.key} style={{ padding:'4px 8px', position:'sticky', top:headerRowHeight, zIndex:20, background:'#f8f9fb' }}>
                      <MultiSelectFilter
                        options={dropdownOptions}
                        selected={selectedValues}
                        allLabel={allLabel}
                        counts={filterCounts}
                        onChange={vals => {
                          if (col.key === 'sport_category') {
                            // Changing category can invalidate previously-
                            // selected sports (e.g. "Goalball" doesn't exist
                            // under Special Olympics), so clear the sport
                            // filter rather than leave a stale selection.
                            setColFilters(f => ({ ...f, sport_category: vals, sport: [] }))
                          } else {
                            setColFilters(f => ({ ...f, [filterKey]: vals }))
                          }
                        }}
                      />
                    </th>
                  )
                })}
                <th style={{ position:'sticky', top:headerRowHeight, zIndex:20, background:'#f8f9fb' }} />
              </tr>
            )}
          </thead>
          <tbody>
            {list.map(a => {
              const isChanged = !!edits[a.id]
              const cols = ALL_COLS.filter(c => isVisible(c.key))
              return (
                <tr key={a.id} className={restrictedView ? 'row-restricted' : undefined} onClick={() => !editMode && !restrictedView && setSelected(a.id)}
                  onMouseEnter={() => setHoveredRowId(a.id)}
                  onMouseLeave={() => setHoveredRowId(prev => prev === a.id ? null : prev)}
                  style={{ cursor: (editMode || restrictedView) ? 'default' : 'pointer', background:isChanged?'#f0f7ff':'' }}>
                  {canEdit(profile) && !editMode && exportSelectMode && (
                    <td onClick={e => e.stopPropagation()}>
                      <input type="checkbox" checked={selectedIds.has(a.id)}
                        onChange={e => {
                          setSelectedIds(prev => {
                            const next = new Set(prev)
                            if (e.target.checked) next.add(a.id); else next.delete(a.id)
                            return next
                          })
                        }} />
                    </td>
                  )}
                  {cols.map((c, i) => {
                    const isFirstCol = i === 0 && c.key === 'name'
                    // Matches the row's own background exactly (changed >
                    // hovered > default), since this cell's inline
                    // background would otherwise ignore both the
                    // tr:hover CSS rule and the isChanged inline style above.
                    const stickyCellBg = isChanged ? '#f0f7ff' : hoveredRowId === a.id ? 'var(--surface2)' : 'var(--surface)'
                    return (
                      <td key={c.key}
                        style={isFirstCol ? {
                          position:'sticky', ...(lang==='ar' ? { right:0 } : { left:0 }), zIndex:10, minWidth:STICKY_NAME_COL_WIDTH,
                          background:stickyCellBg, boxShadow: lang==='ar' ? '-2px 0 4px rgba(0,0,0,.06)' : '2px 0 4px rgba(0,0,0,.06)',
                        } : undefined}>
                        {editMode ? renderEditCell(a, c.key) : renderCell(a, c.key)}
                      </td>
                    )
                  })}
                  {!editMode && !restrictedView && <td><i className="ti ti-chevron-right" style={{ color:'#ccc', fontSize:16 }} /></td>}
                  {editMode && (
                    <td>{isChanged
                      ? <span style={{ display:'flex', alignItems:'center', gap:4, color:'#0085C7', fontSize:12, fontWeight:500 }}><i className="ti ti-check" style={{ fontSize:14 }} />{tx('athletes.modified','Modified')}</span>
                      : <span style={{ color:'var(--text3)', fontSize:12 }}>—</span>
                    }</td>
                  )}
                </tr>
              )
            })}
            {(() => {
              const cols = ALL_COLS.filter(c => isVisible(c.key))
              return list.length === 0 && <tr><td colSpan={cols.length + 1}><div className="empty">{tx('athletes.noAthletesMatch','No athletes match')}</div></td></tr>
            })()}
          </tbody>
        </table>
      </div>

      <style>{`@keyframes spin { to { transform: rotate(360deg) } }`}</style>
    </div>
  )
}
