// Who is deciding. No sign-in locally (design decision 8): the name is asked the first time
// it's needed, kept in this browser, and sent as `by` with every decision.
import * as Dialog from "@radix-ui/react-dialog";
import { createContext, useCallback, useContext, useRef, useState, type FormEvent, type ReactNode } from "react";
import { Button } from "../components/ui/button";

export const NAME_KEY = "triage.decidedBy";

interface Decider {
  name: string | null;
  /** The name, asking for it first if there isn't one. null if the person closes the dialog. */
  ensureName(): Promise<string | null>;
  /** Open the dialog to change the name. */
  changeName(): void;
}

const DeciderContext = createContext<Decider | null>(null);

export function useDecider(): Decider {
  const ctx = useContext(DeciderContext);
  if (!ctx) throw new Error("useDecider needs a DeciderProvider");
  return ctx;
}

export function DeciderProvider({ children }: { children: ReactNode }) {
  const [name, setName] = useState<string | null>(() => localStorage.getItem(NAME_KEY));
  const [open, setOpen] = useState(false);
  const waiting = useRef<((name: string | null) => void) | null>(null);

  const finish = useCallback((value: string | null) => {
    setOpen(false);
    waiting.current?.(value);
    waiting.current = null;
  }, []);

  const save = (value: string) => {
    localStorage.setItem(NAME_KEY, value);
    setName(value);
    finish(value);
  };

  const ensureName = useCallback(() => {
    if (name) return Promise.resolve(name);
    setOpen(true);
    return new Promise<string | null>((resolve) => (waiting.current = resolve));
  }, [name]);

  return (
    <DeciderContext.Provider value={{ name, ensureName, changeName: () => setOpen(true) }}>
      {children}
      <NameDialog open={open} current={name} onSave={save} onCancel={() => finish(null)} />
    </DeciderContext.Provider>
  );
}

function NameDialog(props: { open: boolean; current: string | null; onSave(name: string): void; onCancel(): void }) {
  const submit = (e: FormEvent<HTMLFormElement>) => {
    e.preventDefault();
    const value = String(new FormData(e.currentTarget).get("name") ?? "").trim();
    if (value) props.onSave(value);
  };
  return (
    <Dialog.Root open={props.open} onOpenChange={(open) => !open && props.onCancel()}>
      <Dialog.Portal>
        <Dialog.Overlay className="fixed inset-0 bg-black/60" />
        <Dialog.Content className="fixed top-1/2 left-1/2 w-[min(400px,calc(100vw-32px))] -translate-x-1/2 -translate-y-1/2 rounded-xl border border-edge bg-panel p-5 text-ink shadow-2xl">
          <Dialog.Title className="text-[15px] font-semibold">Who's deciding?</Dialog.Title>
          <Dialog.Description className="mt-1 text-[13px] text-muted">
            Every decision is recorded with a name. It's kept in this browser.
          </Dialog.Description>
          <form onSubmit={submit} className="mt-4 flex flex-col gap-3">
            <label htmlFor="decider-name" className="text-[12px] text-ink-2">
              Your name
            </label>
            <input
              id="decider-name"
              name="name"
              defaultValue={props.current ?? ""}
              maxLength={100}
              autoFocus
              required
              className="h-10 rounded-lg border border-edge bg-ground px-3 text-ink outline-none focus:border-human"
            />
            <div className="flex justify-end gap-2">
              <Button variant="ghost" onClick={props.onCancel}>
                Cancel
              </Button>
              <Button type="submit" variant="approve">
                Save
              </Button>
            </div>
          </form>
        </Dialog.Content>
      </Dialog.Portal>
    </Dialog.Root>
  );
}
