import type { ComponentProps } from "react";
import { Input } from "../../primitives/input.tsx";
import { Field, FieldLabel } from "../../primitives/field.tsx";

export function SettingNumber({
  id,
  label,
  ...props
}: Omit<ComponentProps<typeof Input>, "className" | "type" | "id"> & {
  id: string;
  label: string;
}) {
  return (
    <Field orientation="horizontal" className="ste:min-h-12 ste:gap-2">
      <FieldLabel htmlFor={id}>{label}</FieldLabel>
      <Input
        {...props}
        id={id}
        type="number"
        className="ste:w-28 ste:text-right ste:tabular-nums"
      />
    </Field>
  );
}
