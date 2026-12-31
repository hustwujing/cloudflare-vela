// Leave 2 KiB of the 8 KiB serialized model request for framing and the tool schema.
export const trialPromptLimit = 6144;

export function trialPromptBytes(text: string) {
  return new TextEncoder().encode(JSON.stringify(text)).byteLength - 2;
}
