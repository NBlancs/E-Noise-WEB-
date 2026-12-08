import { useEffect, useState } from "react";
import { Modal } from "../common/Modal";
import { Input, PhoneInput } from "../common/FormFields";
import { phContact, phContactIssue, phDigits } from "../../utils/validation";
const EMPTY = { full_name: "", contact: "" };

// Edit an occupant's name and contact. Occupants create their own accounts,
// and their email is their login, so it is shown but can't be changed here.

export function OccupantModal({ open, initial, onClose, onSubmit }) {
  const [form, setForm] = useState(EMPTY);
  const [errors, setErrors] = useState({});
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState(null);
  // A number saved before the +63 rule that can't be read as one; kept if left blank.
  const [oldContact, setOldContact] = useState("");

  useEffect(() => {
    if (!open) return;
    const saved = initial?.contact || "";
    const digits = phDigits(saved);
    setForm(initial ? { full_name: initial.full_name, contact: digits ?? "" } : EMPTY);
    setOldContact(saved && digits === null ? saved : "");
    setErrors({});
    setError(null);
  }, [open, initial]);

  const update = field => value => setForm(prev => ({ ...prev, [field]: value }));

  const submit = async e => {
    e.preventDefault();
    const next = {};
    if (!form.full_name.trim()) next.full_name = "Enter the occupant's name.";
    else if (form.full_name.trim().length > 100) next.full_name = "Name must be 100 characters or fewer.";
    const contactIssue = phContactIssue(form.contact);
    if (contactIssue) next.contact = contactIssue;
    setErrors(next);
    if (Object.keys(next).length) return;

    setSaving(true);
    setError(null);
    try {
      await onSubmit({ full_name: form.full_name.trim(), contact: form.contact ? phContact(form.contact) : oldContact });
    } catch (err) {
      setError(err.message || "Could not save this occupant.");
    } finally {
      setSaving(false);
    }
  };

  return (
    <Modal open={open} title="Edit occupant" onClose={onClose}>
      <form onSubmit={submit} noValidate>
        <Input label="Full name" value={form.full_name} onChange={update("full_name")} placeholder="e.g. Juan Dela Cruz" error={errors.full_name} required />
        <Input label="Email" type="email" value={initial?.email || ""} onChange={() => {}} readOnly disabled hint="Login email. Only the occupant can change it." />
        <PhoneInput label="Contact number (optional)" digits={form.contact} onChange={update("contact")} error={errors.contact}
          hint={oldContact ? `Saved as "${oldContact}". Type the 10 digits after +63 to update it, or leave blank to keep it.` : undefined} />
        {error && <div className="form-error" role="alert">{error}</div>}
        <div className="form-actions">
          <button type="button" className="btn" onClick={onClose}>Cancel</button>
          <button className="btn btn-primary" disabled={saving}>{saving ? "Saving..." : "Save occupant"}</button>
        </div>
      </form>
    </Modal>
  );
}
