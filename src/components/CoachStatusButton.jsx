import { useState } from 'react'
import { supabase } from '../lib/supabase'
import { toast } from './Toast'

// Statuses a coach may set on their own athletes. Suspended, Retired and
// Under Medical Review stay admin-only. The database function
// coach_set_athlete_status enforces the same rules, so this list is only
// what the form offers — it does not grant any access by itself.
const COACH_STATUSES = [
  ['Active', 'نشط'], ['Inactive', 'غير نشط'], ['On Leave', 'في إجازة'],
  ['Injured', 'مصاب'], ['In Competition', 'في منافسة'], ['In Training Camp', 'في معسكر تدريبي'],
]
const DATED = ['On Leave', 'In Competition', 'In Training Camp']

export default function CoachStatusButton({ athlete, lang, onSaved }) {
  const ar = lang === 'ar'
  const L = (en, a) => ar ? a : en
  const [open, setOpen] = useState(false)
  const [saving, setSaving] = useState(false)
  const [status, setStatus] = useState('Active')
  const [start, setStart] = useState('')
  const [end, setEnd] = useState('')

  // Nothing to offer when an admin has set an admin-only status.
  if (!COACH_STATUSES.some(([s]) => s === (athlete.status || 'Active'))) return null

  function openForm() {
    setStatus(athlete.status || 'Active')
    setStart(athlete.status_start || '')
    setEnd(athlete.status_end || '')
    setOpen(true)
  }

  const dated = DATED.includes(status)

  async function save() {
    if (dated && !start) { toast(L('Please choose a start date', 'يرجى اختيار تاريخ البداية'), 'error'); return }
    if (dated && end && end < start) { toast(L('The return date must be after the start date', 'يجب أن يكون تاريخ الرجوع بعد تاريخ البداية'), 'error'); return }
    setSaving(true)
    const { error } = await supabase.rpc('coach_set_athlete_status', {
      p_athlete_id: athlete.id,
      p_status: status,
      p_start: dated ? start : null,
      p_end: dated ? (end || null) : null,
    })
    setSaving(false)
    if (error) {
      console.error('coach_set_athlete_status error:', error)
      toast(L('The status could not be changed. Please contact the admin.', 'تعذر تغيير الحالة. يرجى التواصل مع المسؤول.'), 'error')
      return
    }
    toast(L('Status updated', 'تم تحديث الحالة'))
    setOpen(false)
    onSaved?.()
  }

  return (
    <>
      <button className="action-btn action-btn-edit" onClick={openForm}>
        <i className="ti ti-refresh" /> {L('Change status', 'تغيير الحالة')}
      </button>
      {open && (
        <div className="modal-overlay" onMouseDown={e => { if (e.target === e.currentTarget && !saving) setOpen(false) }}>
          <div className="modal-box" style={{ width: 420 }}>
            <div className="modal-header">
              <div className="modal-title">{L('Change status', 'تغيير الحالة')}</div>
              <button className="modal-close" onClick={() => setOpen(false)} disabled={saving}><i className="ti ti-x" /></button>
            </div>
            <div className="modal-body">
              <div style={{ fontWeight: 600, marginBottom: 14 }}>{ar && athlete.name_ar ? athlete.name_ar : athlete.name}</div>
              <div className="form-group">
                <label className="form-label" htmlFor="coach-status">{L('Status', 'الحالة')}</label>
                <select id="coach-status" className="form-input" value={status} onChange={e => setStatus(e.target.value)}>
                  {COACH_STATUSES.map(([s, a]) => <option key={s} value={s}>{L(s, a)}</option>)}
                </select>
              </div>
              {dated && (
                <>
                  <div className="form-group">
                    <label className="form-label" htmlFor="coach-status-start">{L('Start date', 'تاريخ البداية')}</label>
                    <input id="coach-status-start" type="date" className="form-input" value={start} onChange={e => setStart(e.target.value)} />
                  </div>
                  <div className="form-group">
                    <label className="form-label" htmlFor="coach-status-end">{L('Return date (optional)', 'تاريخ الرجوع (اختياري)')}</label>
                    <input id="coach-status-end" type="date" className="form-input" value={end} min={start || undefined} onChange={e => setEnd(e.target.value)} />
                  </div>
                </>
              )}
            </div>
            <div className="modal-footer">
              <button className="btn btn-ghost" onClick={() => setOpen(false)} disabled={saving}>{L('Cancel', 'إلغاء')}</button>
              <button className="btn" onClick={save} disabled={saving}>{saving ? L('Saving…', 'جارٍ الحفظ…') : L('Save', 'حفظ')}</button>
            </div>
          </div>
        </div>
      )}
    </>
  )
}
