import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { applyDataSourceSecrets } from "./azure-secrets.ts";
import { azureNames, withDataSourceSecrets, type Answers, type AzureAnswers } from "./config.ts";
import { loadAnswers, save } from "./steps.ts";

function makeInstallDir() {
  const dir = mkdtempSync(join(tmpdir(), "kuriko-az-secrets-"));
  const n = azureNames("acme");
  const initialMain = withDataSourceSecrets('module "kuriko" {\n  data_source_secrets = []\n}\n', [{ name: "old-secret" }]);
  const a = {
    project: "acme",
    region: "uksouth",
    host: "azure",
    azure: {
      subscription: "00000000-0000-0000-0000-000000000001",
      tenant: "00000000-0000-0000-0000-000000000002",
      resourceGroup: n.resourceGroup,
      toolsResourceGroup: n.toolsResourceGroup,
      vault: n.vault,
      stateAccount: n.stateAccount,
      toolAddressCount: 200,
      dataSourceSecrets: [{ name: "old-secret" }],
    } as AzureAnswers,
  } as Answers & { azure: AzureAnswers };
  writeFileSync(join(dir, "main.tf"), initialMain);
  save(dir, a);
  return { dir, initialMain, a };
}

test("applyDataSourceSecrets restores main.tf and answers when terraform fails", async () => {
  const { dir, initialMain, a } = makeInstallDir();
  try {
    let sawUpdated = false;
    await assert.rejects(
      () =>
        applyDataSourceSecrets(dir, a, [{ name: "new-secret" }], {
          usePassword: async () => {},
          apply: async () => {
            sawUpdated = readFileSync(join(dir, "main.tf"), "utf8").includes("new-secret");
            throw new Error("terraform apply failed");
          },
        }),
      /terraform apply failed/,
    );
    assert.equal(sawUpdated, true);
    assert.equal(readFileSync(join(dir, "main.tf"), "utf8"), initialMain);
    assert.deepEqual(a.azure.dataSourceSecrets, [{ name: "old-secret" }]);
    assert.deepEqual(loadAnswers(dir, { azure: true }).azure?.dataSourceSecrets, [{ name: "old-secret" }]);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("applyDataSourceSecrets leaves main.tf and answers untouched if reading the DB password fails", async () => {
  const { dir, initialMain, a } = makeInstallDir();
  try {
    await assert.rejects(
      () =>
        applyDataSourceSecrets(dir, a, [{ name: "new-secret" }], {
          usePassword: async () => {
            throw new Error("vault unreachable");
          },
          apply: async () => {
            throw new Error("should not run");
          },
        }),
      /vault unreachable/,
    );
    assert.equal(readFileSync(join(dir, "main.tf"), "utf8"), initialMain);
    assert.deepEqual(a.azure.dataSourceSecrets, [{ name: "old-secret" }]);
    assert.deepEqual(loadAnswers(dir, { azure: true }).azure?.dataSourceSecrets, [{ name: "old-secret" }]);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
