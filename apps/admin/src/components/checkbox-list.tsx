import { Checkbox } from "@/components/ui/checkbox";
import { Label } from "@/components/ui/label";

/** A labelled list of stock shadcn checkboxes bound to a string array. */
export function CheckboxList<T extends string>({
  idPrefix,
  options,
  value,
  onChange,
}: {
  idPrefix: string;
  options: readonly T[];
  value: T[];
  onChange: (next: T[]) => void;
}) {
  return (
    <div className="flex flex-wrap gap-4">
      {options.map((o) => (
        <div key={o} className="flex items-center gap-2 pointer-coarse:min-h-11">
          <Checkbox
            id={`${idPrefix}-${o}`}
            checked={value.includes(o)}
            onCheckedChange={(checked) => onChange(checked ? [...value, o] : value.filter((v) => v !== o))}
          />
          <Label htmlFor={`${idPrefix}-${o}`}>{o}</Label>
        </div>
      ))}
    </div>
  );
}
