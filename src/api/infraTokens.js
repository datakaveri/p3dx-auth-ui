import { GOV_URL, INFRA_URL } from "../config";
import { listMyInfraPolicies } from "./policies";
import { getInfrastructureDetails } from "./roleRequests";
import { authFetch } from "./session";

// The provider's own cloud token goes straight to the infra manager
// (PUT /infra/v1/me/tokens); it checks the provider is a party with the
// governance layer, which never sees the token.
//   TEE: { workload: "tee", contractId }    FL: { workload: "fl", submissionId, vmSize }
export async function putProviderToken(userToken, { workload, contractId, submissionId, vmSize }, armToken) {
  const body = { workload, token: (armToken || "").trim() };
  if (contractId) body.contractId = contractId;
  if (submissionId) body.submissionId = submissionId;
  if (vmSize) body.vmSize = vmSize;
  return infraCall(userToken, "PUT", body, "Failed to save the Azure token");
}

export async function deleteProviderToken(userToken, { workload, contractId, submissionId }) {
  return infraCall(userToken, "DELETE", { workload, contractId, submissionId }, "Failed to delete the Azure token");
}

async function infraCall(userToken, method, body, fallback) {
  const res = await authFetch(`${INFRA_URL}/me/tokens`, {
    method,
    headers: { "Content-Type": "application/json", Authorization: `Bearer ${userToken}` },
    body: JSON.stringify(body),
  });
  let data = null;
  try { data = await res.json(); } catch { /* empty body */ }
  if (!res.ok || data?.status === "FAILED") throw new Error(data?.message || data?.error || fallback);
  return data;
}

// FL: the VM size the provider saved on the FL Azure setup page (APD), sent
// with the token as the governance layer used to. "" when none is saved.
export async function savedFlVmSize(userToken) {
  const list = await listMyInfraPolicies(userToken);
  for (const item of (Array.isArray(list?.data) ? list.data : []).filter(i => i.provider === "azure")) {
    const res = await getInfrastructureDetails(userToken, item.item_id);
    const azure = res?.infrastructure?.azure;
    if (res?.status === "SUCCESS" && azure && (!azure.vm_name || azure.vm_name === "FL-VM")) return azure.vm_size || "";
  }
  return "";
}

// FL, AZURE_TOKEN_STORE=infra-manager: tell the governance layer a fresh
// token was given, so it retries the session's pending VM teardown.
export async function notifyAzureTokenReplaced(userToken, submissionId) {
  const res = await authFetch(`${GOV_URL}/me/fl/azure-access/replaced`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Authorization: `Bearer ${userToken}` },
    body: JSON.stringify({ submission_id: submissionId }),
  });
  if (!res.ok) throw new Error("The token was saved, but the governance layer could not retry the VM cleanup");
}
