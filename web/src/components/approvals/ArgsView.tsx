// The frozen arguments of a write: exactly what runs if it's approved.
// A reply reads as an email; anything else as a list of fields.

const isText = (v: unknown): v is string => typeof v === "string";

export function ArgsView({ tool, args }: { tool: string; args: Record<string, unknown> }) {
  if (tool === "send_reply" && isText(args.message)) {
    return (
      <div className="rounded-lg border border-line bg-ground px-3 py-2.5 text-[13px] leading-[19px]">
        <div className="text-[12px] text-muted">Email to the customer</div>
        <p className="mt-1.5 whitespace-pre-wrap">{args.message}</p>
      </div>
    );
  }
  // The case is in the group's header already.
  const fields = Object.entries(args).filter(([key]) => key !== "case_id");
  if (fields.length === 0) return null;
  return (
    <dl className="grid grid-cols-[auto_1fr] gap-x-3 gap-y-1 text-[13px]">
      {fields.map(([key, value]) => (
        <div key={key} className="contents">
          <dt className="font-mono text-[12px] leading-5 text-muted">{key}</dt>
          <dd className={isText(value) ? "whitespace-pre-wrap" : "font-mono text-[12px] leading-5"}>
            {isText(value) ? value : JSON.stringify(value)}
          </dd>
        </div>
      ))}
    </dl>
  );
}
