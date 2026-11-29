#!/usr/bin/env bash
# Resource limits for the worker host (a t4g.small: 2 vCPU, 2 GB), so a lesson-video
# transcode can't take the host down (DEPLOY.md §4). Runs as root ON the worker host;
# the deploy workflow sends it through AWS Systems Manager (scripts/apply-worker-limits.sh).
# Idempotent: safe on every deploy, and it never restarts the worker.
#
#   worker-host-limits.sh <deploy-user>
set -euo pipefail
DEPLOY_USER="${1:?usage: worker-host-limits.sh <deploy-user>}"
UNIT="pm2-${DEPLOY_USER}.service" # created by `pm2 startup systemd -u <deploy-user>`
SWAP_MB=2048

# 1. Swap: a cushion for two encodes and the worker on 2 GB of RAM (not working memory).
if swapon --show=NAME --noheadings | grep -q .; then
  echo "swap: already on ($(swapon --show=NAME,SIZE --noheadings | tr '\n' ' '))"
else
  free_mb=$(df -Pm / | awk 'NR==2 {print $4}')
  if [ "$free_mb" -lt $((SWAP_MB + 4096)) ]; then
    echo "swap: skipped, only ${free_mb} MB free on / (transcodes need the room)" >&2
  else
    [ -f /swapfile ] || { dd if=/dev/zero of=/swapfile bs=1M count=$SWAP_MB status=none; chmod 600 /swapfile; mkswap -q /swapfile; }
    swapon /swapfile
    grep -q '^/swapfile ' /etc/fstab || echo '/swapfile none swap sw 0 0' >>/etc/fstab
    echo "swap: ${SWAP_MB} MB on /swapfile"
  fi
fi
echo 'vm.swappiness=10' >/etc/sysctl.d/90-bodhira-swappiness.conf
sysctl -q -w vm.swappiness=10

# 2. Caps on PM2 and everything it starts (the worker and its ffmpeg): live, and kept
#    across reboots (set-property writes a drop-in). Over MemoryHigh the group is slowed;
#    at MemoryMax the kernel kills a process in it (normally an ffmpeg: that attempt is
#    retried) instead of the host running out. CPUWeight lets sshd and Redis win.
if systemctl cat "$UNIT" >/dev/null 2>&1; then
  systemctl set-property "$UNIT" MemoryHigh=1200M MemoryMax=1500M CPUWeight=50
  echo "limits: $(systemctl show "$UNIT" -p MemoryHigh -p MemoryMax -p CPUWeight | tr '\n' ' ')"
else
  echo "limits: $UNIT not found; run 'pm2 startup systemd -u $DEPLOY_USER --hp /home/$DEPLOY_USER' once (DEPLOY.md §4)" >&2
  exit 1
fi
free -m | sed -n '1,3p'
