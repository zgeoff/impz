export function findHostName(header: string | null): string | null {
  if (header === null || header === '') {
    return null;
  }

  try {
    return new URL(`http://${header}`).hostname.toLowerCase();
  } catch {
    return null;
  }
}
