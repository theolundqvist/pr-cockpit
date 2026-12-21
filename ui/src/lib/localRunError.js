// Main only forwards curated setup errors; never render subprocess output here.
export function localRunError(error, fallback) {
  if (typeof error?.message !== "string") return fallback;
  const message = error.message
    .replace(/^Error invoking remote method ['"]cockpit:local-run:[^'"]+['"]:\s*(?:Error:\s*)?/, "")
    .replace(/[\u0000-\u001f\u007f]+/g, " ")
    .trim();
  return message ? message.slice(0, 500) : fallback;
}
