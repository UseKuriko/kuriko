-- Which feature requests and bug reports a deploy says it addresses (deploy_files' fixes, from
-- Claude). When that version goes live, the gateway closes them, and the closing event names it.
create table deployment_fixes (
  deployment_id text not null references deployments(id) on delete cascade,
  tool_id       text not null,
  number        int not null,
  primary key (deployment_id, number),
  foreign key (tool_id, number) references tool_issues (tool_id, number) on delete cascade
);
create index deployment_fixes_by_issue on deployment_fixes (tool_id, number);

alter table tool_issue_events add column deployment_id text references deployments(id) on delete set null;
