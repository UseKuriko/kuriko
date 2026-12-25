#!/usr/bin/env bash
# Checks Kuriko's Terraform without a cloud account: its formatting, and that every module and example
# under this folder is valid, with the provider versions their lock files pin. CI runs it on every pull
# request; to run it yourself you only need terraform: infra/terraform/check.sh
set -euo pipefail
cd "$(dirname "${BASH_SOURCE[0]}")"

echo "== formatting"
terraform fmt -check -recursive -diff

# In a copy, so nothing here changes: init writes .terraform and adds this machine's checksums to lock files.
copy="$(mktemp -d)"
trap 'rm -rf "$copy"' EXIT
git ls-files -z --cached --others --exclude-standard | tar --null -T - -cf - | tar -xf - -C "$copy"
cd "$copy"

failed=()
while read -r dir; do
  # A module that needs its caller's providers (AWS's, for us-east-1) isn't valid alone: its example checks it.
  if grep -qs "configuration_aliases" "$dir"/*.tf; then
    echo "== $dir: checked by its example"
    continue
  fi
  echo "== $dir"
  # The examples name a released module. Check them against the one here, with its lock file.
  if [[ "$dir" == */examples/* ]]; then
    printf 'module "kuriko" {\n  source = "../.."\n}\n' > "$dir/check_override.tf"
    if [[ -f "$dir/../../.terraform.lock.hcl" ]]; then cp "$dir/../../.terraform.lock.hcl" "$dir/"; fi
  fi
  if ! { terraform -chdir="$dir" init -backend=false -input=false > init.log 2>&1 || { cat init.log; false; }; } ||
    ! terraform -chdir="$dir" validate; then
    failed+=("$dir")
  fi
  rm -rf "$dir/.terraform" # providers are large, and each folder downloads its own
done < <(find . -name '*.tf' -exec dirname {} \; | sort -u)

if ((${#failed[@]})); then
  echo "Not valid: ${failed[*]}"
  exit 1
fi
