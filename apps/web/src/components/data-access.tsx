import type { ResourceAccess, SourceAccess } from "@kuriko/access";
import type { Connector, MyConnection, Tool } from "@kuriko/db/client";
import { SourceMark } from "./source-mark.tsx";
import { Check, EyeOff, Filter, Lock, PenLine, Plug, ShieldCheck, cx } from "./ui.tsx";

// "Your data access" on the home page: one row per data source, saying in plain words what you get
// from each of its tables, what's hidden, whether it needs your own account connected, and which
// tools you can open use it.

const baseUrlOf = (c: Connector | null) => (typeof c?.config.base_url === "string" ? c.config.base_url : undefined);

const KIND: Record<string, string> = { postgres: "Postgres", bigquery: "BigQuery", snowflake: "Snowflake", api: "API" };

export function DataAccess(props: { sources: SourceAccess[]; connectors: Connector[]; connections: MyConnection[]; tools: Tool[] }) {
  const { sources, connectors, connections, tools } = props;
  if (!sources.length)
    return (
      <div className="mt-4 flex items-start gap-3 rounded-xl border bg-card p-4 text-sm text-muted-foreground">
        <Lock className="mt-0.5 size-4 shrink-0" />
        <p>None of your groups grant any data yet. When an admin connects a data source and gives one of your groups access, it shows up here.</p>
      </div>
    );

  return (
    <>
      <ul className="mt-4 overflow-hidden rounded-lg border bg-card text-card-foreground" data-testid="data-access">
        {sources.map((s, i) => {
          const c = connectors.find((x) => x.id === s.connector);
          const usedBy = tools.filter((t) => t.needs.some((n) => n.connector === s.connector));
          return (
            <Source
              key={s.connector}
              first={i === 0}
              source={s}
              connector={c ?? null}
              connection={c?.credentialMode === "delegated" ? (connections.find((x) => x.connector === s.connector) ?? null) : undefined}
              usedBy={usedBy}
            />
          );
        })}
      </ul>
      <p className="mt-3 flex items-center gap-1.5 text-xs text-muted-foreground">
        <ShieldCheck className="size-3.5 text-emerald-500" />
        Tools only ever reach data through Kuriko, as the person using them. Every request is in the audit log.
      </p>
    </>
  );
}

/** One source on one row: what it is, its tables (what's limited is on hover), and how you can use it. */
function Source(props: { first: boolean; source: SourceAccess; connector: Connector | null; connection: MyConnection | null | undefined; usedBy: Tool[] }) {
  const { source, connector, connection, usedBy } = props;
  const name = connector?.name ?? source.connector;
  const kind = connector ? (KIND[connector.kind] ?? connector.kind) : null;
  const perPerson = connection !== undefined;
  const used = usedBy.length ? `Used by ${usedBy.length === 1 ? usedBy[0]!.name : `${usedBy[0]!.name} and ${usedBy.length - 1} more`}` : null;
  return (
    <li
      className={cx(
        "grid grid-cols-[auto_minmax(0,1fr)] items-center gap-x-3.5 gap-y-2.5 px-4 py-3 sm:grid-cols-[auto_minmax(0,13rem)_minmax(0,1fr)_auto]",
        !props.first && "border-t",
      )}
      title={`Through ${source.via.join(", ")}`}
    >
      <SourceMark source={{ id: source.connector, name, kind: connector?.kind ?? "", baseUrl: baseUrlOf(connector) }} />
      <div className="min-w-0">
        <p className="truncate text-sm font-medium">{name}</p>
        <p className="truncate text-xs text-muted-foreground">
          {[kind, perPerson ? "your own account" : null].filter(Boolean).join(" · ")}
          {used && (
            <>
              {kind || perPerson ? " · " : ""}
              {usedBy.length === 1 ? (
                <a href={`/tools/${usedBy[0]!.id}`} className="underline-offset-4 hover:text-foreground hover:underline">
                  {used}
                </a>
              ) : (
                used
              )}
            </>
          )}
        </p>
      </div>
      <ul className="col-span-2 flex flex-wrap gap-1.5 sm:col-span-1">
        {source.resources.map((r) => (
          <Table key={r.resource} resource={r} write={r.access === "write"} />
        ))}
      </ul>
      <div className="col-span-2 flex justify-start sm:col-span-1 sm:justify-end">
        {perPerson ? (
          connection ? (
            <span className="flex items-center gap-1.5 text-xs text-muted-foreground" title={`Connected ${connection.connectedAt.toLocaleDateString()}${connection.account ? ` as ${connection.account}` : ""}`}>
              <Check className="size-3.5 text-emerald-500" /> Connected
            </span>
          ) : (
            <a href={`/connect/${source.connector}`} target="_blank" rel="noopener" className="inline-flex h-7 items-center gap-1.5 rounded-md border bg-background px-2.5 text-xs font-medium transition-colors hover:bg-muted">
              <Plug className="size-3.5" /> Connect
            </a>
          )
        ) : (
          <AccessTag access={source.access} />
        )}
      </div>
    </li>
  );
}

function AccessTag({ access }: { access: SourceAccess["access"] }) {
  return access === "write" ? (
    <span className="inline-flex items-center gap-1 rounded-sm bg-amber-500/12 px-1.5 py-0.5 text-[11px] font-medium whitespace-nowrap text-amber-700 dark:text-amber-400">
      <PenLine className="size-3" /> Read &amp; write
    </span>
  ) : (
    <span className="rounded-sm bg-muted px-1.5 py-0.5 text-[11px] font-medium whitespace-nowrap text-muted-foreground">Read only</span>
  );
}

/** A table, with small marks for what's different about it: you can change it, fields are hidden, only some rows. */
function Table({ resource: r, write }: { resource: ResourceAccess; write: boolean }) {
  const hidden = [...r.hidden, ...r.partlyHidden];
  const notes = [
    write ? "You can change it" : "Read only",
    r.rows ? `Only rows where ${r.rows.join(", or ")}` : null,
    r.hidden.length ? `${list(r.hidden)} hidden` : null,
    r.partlyHidden.length ? `${list(r.partlyHidden)} hidden on some rows` : null,
  ].filter(Boolean);
  return (
    <li title={notes.join(". ")} className="inline-flex items-center gap-1.5 rounded-sm border bg-muted/40 px-1.5 py-0.5 text-xs">
      <span className={r.resource === "*" ? "font-medium" : "font-mono"}>{r.resource === "*" ? "Every table" : r.resource}</span>
      {write && <PenLine aria-label="You can change it" className="size-3 text-amber-600 dark:text-amber-400" />}
      {r.rows && <Filter aria-label="Only some rows" className="size-3 text-muted-foreground" />}
      {hidden.length > 0 && (
        <span className="inline-flex items-center gap-0.5 text-muted-foreground">
          <EyeOff className="size-3" />
          {hidden.length}
        </span>
      )}
    </li>
  );
}

const list = (xs: string[]) => (xs.length > 1 ? `${xs.slice(0, -1).join(", ")} and ${xs.at(-1)}` : xs[0]!);
