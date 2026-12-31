import type { WorkflowInstanceModifier } from "cloudflare:test";

export async function mockSandbox(m: WorkflowInstanceModifier) {
  m.mockStepResult({name:"read-terminal-0"},{done:true});
  for (const name of ["resolve-sandbox", "start-sandbox", "wait-sandbox-ready", "submit-execution"]) {
    m.mockStepResult({ name }, {});
  }
}
