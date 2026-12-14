import { useMutation, useQueryClient } from "@tanstack/react-query";
import { useState } from "react";
import { ResponsiveDialog, ResponsiveDialogFooter } from "@/components/responsive-dialog";
import { Alert, AlertDescription } from "@/components/ui/alert";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Textarea } from "@/components/ui/textarea";
import { api, unwrap, type Contact } from "@/lib/api";

export interface ContactDraft {
  name?: string | null;
  phone?: string | null;
  email?: string | null;
  organisation?: string | null;
  notes?: string | null;
}

/** Add a contact (no `contact`) or edit one. `initial` prefills a new contact, e.g. from a message's recipient. */
export function ContactFormDialog({
  contact,
  initial,
  onClose,
  onSaved,
}: {
  contact?: Contact;
  initial?: ContactDraft;
  onClose: () => void;
  onSaved?: (c: Contact) => void;
}) {
  const qc = useQueryClient();
  const start = contact ?? initial ?? {};
  const [name, setName] = useState(start.name ?? "");
  const [phone, setPhone] = useState(start.phone ?? "");
  const [email, setEmail] = useState(start.email ?? "");
  const [organisation, setOrganisation] = useState(start.organisation ?? "");
  const [notes, setNotes] = useState(start.notes ?? "");
  const phoneChanged = Boolean(contact?.whatsapp_confirmed) && phone.trim() !== (contact?.phone ?? "");

  const save = useMutation({
    mutationFn: async () => {
      const body = { name: name.trim(), phone: phone.trim() || null, email: email.trim() || null, organisation: organisation.trim() || null, notes: notes.trim() || null };
      return contact
        ? unwrap(await api.contacts[":id"].$patch({ param: { id: contact.id }, json: body }))
        : unwrap(await api.contacts.$post({ json: body }));
    },
    onSuccess: (c) => {
      void qc.invalidateQueries({ queryKey: ["contacts"] });
      void qc.invalidateQueries({ queryKey: ["contact"] });
      void qc.invalidateQueries({ queryKey: ["messages"] });
      void qc.invalidateQueries({ queryKey: ["message"] });
      void qc.invalidateQueries({ queryKey: ["opt-outs"] });
      onSaved?.(c);
      onClose();
    },
  });

  return (
    <ResponsiveDialog open onClose={onClose} title={contact ? "Edit contact" : "Add contact"} className="sm:max-w-lg">
      <form
        className="flex flex-col gap-3"
        onSubmit={(e) => {
          e.preventDefault();
          save.mutate();
        }}
      >
        <div className="flex flex-col gap-2">
          <Label htmlFor="contact-name">Name</Label>
          <Input id="contact-name" autoFocus={!contact} autoComplete="off" value={name} onChange={(e) => setName(e.target.value)} />
        </div>
        <div className="grid gap-3 sm:grid-cols-2">
          <div className="flex flex-col gap-2">
            <Label htmlFor="contact-phone">Phone</Label>
            <Input id="contact-phone" type="tel" inputMode="tel" autoComplete="off" placeholder="+1 202 555 0101" value={phone} onChange={(e) => setPhone(e.target.value)} />
          </div>
          <div className="flex flex-col gap-2">
            <Label htmlFor="contact-email">Email</Label>
            <Input id="contact-email" type="email" autoComplete="off" placeholder="someone@example.com" value={email} onChange={(e) => setEmail(e.target.value)} />
          </div>
        </div>
        <div className="flex flex-col gap-2">
          <Label htmlFor="contact-org">Organisation</Label>
          <Input id="contact-org" autoComplete="off" placeholder="Optional" value={organisation} onChange={(e) => setOrganisation(e.target.value)} />
        </div>
        <div className="flex flex-col gap-2">
          <Label htmlFor="contact-notes">Notes</Label>
          <Textarea id="contact-notes" rows={3} placeholder="Optional" value={notes} onChange={(e) => setNotes(e.target.value)} />
        </div>
        {phoneChanged && (
          <Alert>
            <AlertDescription>A new number is not WhatsApp confirmed: it gets backup SMS until you tick it again.</AlertDescription>
          </Alert>
        )}
        {save.error && (
          <Alert variant="destructive">
            <AlertDescription>{save.error.message}</AlertDescription>
          </Alert>
        )}
        <ResponsiveDialogFooter>
          <Button type="button" variant="outline" onClick={onClose}>
            Cancel
          </Button>
          <Button type="submit" disabled={!name.trim() || !(phone.trim() || email.trim()) || save.isPending}>
            {contact ? "Save" : "Add contact"}
          </Button>
        </ResponsiveDialogFooter>
      </form>
    </ResponsiveDialog>
  );
}
