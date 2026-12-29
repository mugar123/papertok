export const introRecords = new Map<string, string>();

export async function readAccountAgentIntro(uid: string) {
  return introRecords.get(uid) ?? null;
}

export async function saveAccountAgentIntro(uid: string, version: string) {
  introRecords.set(uid, version);
}
