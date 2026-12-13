import { useRef } from "react";
import { Upload } from "lucide-react";
import { Button } from "../primitives/button.tsx";

export function JsonFilePicker({
  id,
  label,
  disabled,
  onFile,
}: {
  id: string;
  label: string;
  disabled: boolean;
  onFile: (file: File) => void;
}) {
  const input = useRef<HTMLInputElement>(null);
  return (
    <>
      <input
        ref={input}
        id={id}
        hidden
        type="file"
        accept=".json,application/json"
        aria-label={label}
        disabled={disabled}
        onChange={(event) => {
          const file = event.currentTarget.files?.[0];
          event.currentTarget.value = "";
          if (file) {
            onFile(file);
          }
        }}
      />
      <Button
        type="button"
        aria-controls={id}
        variant="outline"
        className="ste:w-full"
        disabled={disabled}
        onClick={() => input.current?.click()}
      >
        <Upload />
        选择 JSON 文件
      </Button>
    </>
  );
}
