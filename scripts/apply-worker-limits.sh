#!/usr/bin/env bash
# Applies the worker host's limits from GitHub Actions (DEPLOY.md §4), with the deploy's
# AWS role (OIDC):
#   1. standard CPU credits: long encodes slow down to the baseline instead of billing
#      surplus CPU (the t4g default, "unlimited", bills it);
#   2. scripts/worker-host-limits.sh as root on the host, through AWS Systems Manager
#      (no sudo for the SSH deploy user, which can write the release folder).
#
#   scripts/apply-worker-limits.sh <instance-id> <deploy-user>
#
# Needs: the instance in Systems Manager (SSM agent, preinstalled on Amazon Linux 2023,
# and an instance profile with AmazonSSMManagedInstanceCore); the role allowed
# ec2:ModifyInstanceCreditSpecification, ssm:SendCommand (AWS-RunShellScript on this
# instance) and ssm:GetCommandInvocation.
set -euo pipefail
cd "$(dirname "$0")/.."
ID="${1:?usage: scripts/apply-worker-limits.sh <instance-id> <deploy-user>}"
DEPLOY_USER="${2:?usage: scripts/apply-worker-limits.sh <instance-id> <deploy-user>}"
[[ "$DEPLOY_USER" =~ ^[a-z_][a-z0-9_-]*$ ]] || { echo "Bad deploy user name" >&2; exit 1; }

echo "== CPU credits: standard ($ID)"
aws ec2 modify-instance-credit-specification \
  --instance-credit-specifications "InstanceId=$ID,CpuCredits=standard" \
  --query 'SuccessfulInstanceCreditSpecifications[].InstanceId' --output text

echo "== Host limits (Systems Manager)"
SCRIPT=$(base64 -w0 <scripts/worker-host-limits.sh)
PARAMS=$(mktemp)
trap 'rm -f "$PARAMS"' EXIT
printf '{"commands":["echo %s | base64 -d > /tmp/bodhira-limits.sh && bash /tmp/bodhira-limits.sh %s; s=$?; rm -f /tmp/bodhira-limits.sh; exit $s"]}' \
  "$SCRIPT" "$DEPLOY_USER" >"$PARAMS"
CMD=$(aws ssm send-command --instance-ids "$ID" --document-name AWS-RunShellScript \
  --comment "bodhira worker limits" --timeout-seconds 300 \
  --parameters "file://$PARAMS" --query Command.CommandId --output text)
status=Pending
for _ in $(seq 1 60); do
  status=$(aws ssm get-command-invocation --command-id "$CMD" --instance-id "$ID" \
    --query Status --output text 2>/dev/null || echo Pending)
  case "$status" in Pending | InProgress | Delayed) sleep 5 ;; *) break ;; esac
done
aws ssm get-command-invocation --command-id "$CMD" --instance-id "$ID" \
  --query '[StandardOutputContent, StandardErrorContent]' --output text || true
[ "$status" = Success ] || { echo "Host limits: $status" >&2; exit 1; }
