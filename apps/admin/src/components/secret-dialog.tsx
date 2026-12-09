import { CheckIcon, CopyIcon } from "lucide-react";
import { useState } from "react";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { InputGroup, InputGroupAddon, InputGroupButton, InputGroupInput } from "@/components/ui/input-group";

export interface OneTimeSecret {
  title: string;
  /** e.g. "key", "token", "secret" — used in "Copy this key now". */
  noun: string;
  value: string;
}

/**
 * Shows a new key, token or secret once: read-only monospace field, copy button and Done.
 * Nothing about it stays on the page once closed.
 */
export function SecretDialog({ secret, onDone }: { secret: OneTimeSecret | null; onDone: () => void }) {
  const [copied, setCopied] = useState(false);
  const copy = async () => {
    if (!secret) return;
    await navigator.clipboard.writeText(secret.value);
    setCopied(true);
  };
  const done = () => {
    setCopied(false);
    onDone();
  };

  return (
    <Dialog open={secret !== null} onOpenChange={(o) => !o && done()} disablePointerDismissal>
      <DialogContent showCloseButton={false} className="sm:max-w-lg">
        <DialogHeader>
          <DialogTitle>{secret?.title}</DialogTitle>
          <DialogDescription>Copy this {secret?.noun ?? "secret"} now — it won't be shown again.</DialogDescription>
        </DialogHeader>
        <InputGroup>
          <InputGroupInput
            readOnly
            aria-label={secret?.title}
            className="font-mono"
            value={secret?.value ?? ""}
            onFocus={(e) => e.currentTarget.select()}
          />
          <InputGroupAddon align="inline-end">
            <InputGroupButton size="icon-xs" aria-label="Copy" onClick={() => void copy()}>
              {copied ? <CheckIcon /> : <CopyIcon />}
            </InputGroupButton>
          </InputGroupAddon>
        </InputGroup>
        <DialogFooter>
          <Button onClick={done}>Done</Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
