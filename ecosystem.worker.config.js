// The background-job worker under PM2 on the worker host (DEPLOY.md section 4).
// Same build as the web API; APP_TYPE=WORKER picks the worker. One process.
// Environment: the .env in the API root (the app loads it itself).
module.exports = {
  apps: [
    {
      name: 'bodhira-worker',
      script: 'dist/main.js',
      cwd: __dirname,
      env: { APP_TYPE: 'WORKER' },
      instances: 1,
      exec_mode: 'fork',
      // Let short jobs finish on stop/restart. A transcode still running after this is
      // killed with its ffmpeg (treekill, the default) and runs again from the start once.
      kill_timeout: 120000,
      // 2026-11-29: a leaking worker restarts before the 2 GB host runs out. Counts the Node
      // process only; ffmpeg is capped by the systemd MemoryMax (DEPLOY.md section 4).
      max_memory_restart: '600M',
      // The V8 heap stays under that limit (it collects harder near the cap). Swap, the
      // systemd memory caps and CPU credits are applied by the deploy workflow
      // (scripts/apply-worker-limits.sh), since they need root and the AWS API.
      node_args: '--max-old-space-size=448',
      // Back off when it crash-loops (a bad deploy) instead of restarting at once, forever.
      exp_backoff_restart_delay: 1000,
    },
  ],
};
