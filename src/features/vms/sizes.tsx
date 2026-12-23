import { Field } from "@/web/components/form.tsx";
import { Input } from "@/web/components/ui/input.tsx";

/** The name of the field, for a form that checks it itself. */
export const diskField = "disk";

/** How large a VM is. All values are texts, as somebody types them. */
export function Sizes({
  cpus,
  memory,
  size,
  minSize,
  setCpus,
  setMemory,
  setSize,
}: {
  cpus: string;
  memory: string;
  /** Undefined for a disk that SnakeDen can't change. */
  size?: string;
  /** A disk can't get smaller. */
  minSize: number;
  setCpus: (value: string) => void;
  setMemory: (value: string) => void;
  setSize: (value: string) => void;
}) {
  return (
    <div className="grid items-start gap-5 @lg:grid-cols-3 @lg:gap-3">
      <Field label="Processors">
        {(props) => (
          <Input
            {...props}
            type="number"
            {...{ required: true, min: 1, max: 256, step: 1, value: cpus }}
            onChange={({ target }) => setCpus(target.value)}
          />
        )}
      </Field>
      <Field label="Memory in GB">
        {(props) => (
          <Input
            {...props}
            type="number"
            {...{ required: true, min: 0.5, step: 0.5, value: memory }}
            onChange={({ target }) => setMemory(target.value)}
          />
        )}
      </Field>
      {size !== undefined && (
        <Field label="Disk in GB">
          {(props) => (
            <Input
              {...props}
              type="number"
              {...{ required: true, min: minSize, max: 65_536, step: 1 }}
              name={diskField}
              value={size}
              onChange={({ target }) => setSize(target.value)}
            />
          )}
        </Field>
      )}
    </div>
  );
}
