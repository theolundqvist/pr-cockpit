// app.exit() skips before-quit. Both updater handoff and ordinary Quit must join
// the same local process cleanup before allowing Electron to leave.
function createLocalRunShutdown({ getService, timeoutMs = 15_000 }) {
  let pending = null;
  let finished = false;
  return {
    finished: () => finished,
    run() {
      if (finished) return Promise.resolve();
      if (pending) return pending;
      let timer;
      const deadline = new Promise((_, reject) => {
        timer = setTimeout(() => reject(new Error("Local app shutdown timed out. Stop the local run and try again.")), timeoutMs);
      });
      pending = Promise.race([Promise.resolve().then(() => getService()?.dispose()), deadline])
        .then(() => { finished = true; })
        .finally(() => { clearTimeout(timer); pending = null; });
      return pending;
    },
  };
}

module.exports = { createLocalRunShutdown };
