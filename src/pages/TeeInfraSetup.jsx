import { useEffect, useMemo, useState } from "react";
import { Link, useLocation, useNavigate, useOutletContext } from "react-router-dom";
import { listMyInfraPolicies, submitPolicy } from "../api/policies";
import { getInfrastructureDetails } from "../api/roleRequests";
import { putProviderToken } from "../api/infraTokens";
import { getClassesForProvider, getSizesForClass } from "../data/instanceSizeData";
import { CodeBlock, Step } from "./FlInfraSetup";
import { generateInfraId, slugify } from "../utils/infraIds";
import "../styles/notifications.css";

// The TEE runs in a confidential VM (AMD SEV-SNP) that the infra manager
// creates in the provider's Azure with Terraform (p3dx-infra-manager,
// terraform/tee-podvm). These names must match the infra manager's
// TEE_PROVIDER_VM_NAME / _VNET_NAME / _SUBNET_NAME defaults.
export const VM_NAME = "TEE-VM";
export const VNET_NAME = "p3dx-tee-vnet";
export const SUBNET_NAME = "p3dx-tee-subnet";
export const DEFAULT_VM_SIZE = "Standard_DC2as_v5";
export const ROLE_NAME = "P3DX TEE VM Create Delete Only";
export const APP_NAME = "p3dx-tee-vm-creator";
export const RG_SUGGESTION = "p3dx-tee-rg";
// The pod VM image is published only in this region.
const REGION = "westeurope";
const REGION_LABEL = "West Europe";
const ADDRESS_SUGGESTION = "10.61.0.0/24";
// P3DX side: the cluster network the TEE VM talks to, and ranges it must not overlap.
const P3DX_NETWORK = "172.16.0.0/24";
const NO_OVERLAP = ["172.16.0.0/16", "10.42.0.0/16", "10.43.0.0/16"];
// VXLAN port of the P3DX TEE cloud-api-adaptor (tested end to end on 15 Dec; 4791 failed).
const VXLAN_PORT = "4790";
const AGENT_PORT = "15150";
const POLICY_NAME = "P3DX TEE VM restriction";

// AMD SEV-SNP sizes only (DCas/DCads/ECas/ECads v5 and v6).
const CONFIDENTIAL_SIZE = /^Standard_[DE]C\d+a(d)?s_v[56]$/;
const SIZES = getClassesForProvider("azure")
  .flatMap(c => getSizesForClass("azure", c).map(s => ({ ...s, vmClass: c })))
  .filter(s => CONFIDENTIAL_SIZE.test(s.name));

const ROLE_ACTIONS = `"Microsoft.Resources/subscriptions/resourceGroups/read",
"Microsoft.Resources/deployments/*",
"Microsoft.Compute/virtualMachines/read",
"Microsoft.Compute/virtualMachines/write",
"Microsoft.Compute/virtualMachines/delete",
"Microsoft.Compute/disks/read",
"Microsoft.Compute/disks/write",
"Microsoft.Compute/disks/delete",
"Microsoft.Network/virtualNetworks/read",
"Microsoft.Network/virtualNetworks/subnets/read",
"Microsoft.Network/virtualNetworks/subnets/join/action",
"Microsoft.Network/virtualNetworks/virtualNetworkPeerings/read",
"Microsoft.Network/virtualNetworks/virtualNetworkPeerings/write",
"Microsoft.Network/virtualNetworks/virtualNetworkPeerings/delete",
"Microsoft.Network/networkInterfaces/read",
"Microsoft.Network/networkInterfaces/write",
"Microsoft.Network/networkInterfaces/delete",
"Microsoft.Network/networkInterfaces/join/action"`;

const policyRule = vmSize => `{
  "mode": "Indexed",
  "policyRule": {
    "if": {
      "allOf": [
        { "field": "type", "equals": "Microsoft.Compute/virtualMachines" },
        { "anyOf": [
          { "field": "name", "notEquals": "${VM_NAME}" },
          { "field": "Microsoft.Compute/virtualMachines/sku.name", "notEquals": "${vmSize}" }
        ]}
      ]
    },
    "then": { "effect": "deny" }
  }
}`;

const TOKEN_CMD = `curl -s -X POST "https://login.microsoftonline.com/<tenant-id>/oauth2/v2.0/token" \\
  --data-urlencode "client_id=<client-id>" \\
  --data-urlencode "client_secret=<secret-value>" \\
  --data-urlencode "scope=https://management.azure.com/.default" \\
  --data-urlencode "grant_type=client_credentials" | jq -r .access_token`;

const VNET_ID_CMD = `az network vnet show -g <resource-group> -n ${VNET_NAME} --query id -o tsv`;

export default function TeeInfraSetup() {
  const { user, token } = useOutletContext();
  const navigate = useNavigate();
  const location = useLocation();

  const hasInfraRole = useMemo(() => (user?.roles || []).includes("infra_provider"), [user]);
  const sizes = SIZES;

  const [vmSize, setVmSize] = useState(DEFAULT_VM_SIZE);
  // Reused on save so the new policy supersedes the saved one.
  const [existingInfraId, setExistingInfraId] = useState(null);
  const [loadingExisting, setLoadingExisting] = useState(true);
  const [saving, setSaving] = useState(false);
  const [saved, setSaved] = useState(false);
  const [error, setError] = useState(null);
  // Giving the token for one contract (sent to the infra manager only).
  const [tokenContractId, setTokenContractId] = useState("");
  const [armToken, setArmToken] = useState("");
  const [tokenBusy, setTokenBusy] = useState(false);
  const [tokenMessage, setTokenMessage] = useState(null);

  const giveToken = async e => {
    e.preventDefault();
    const contractId = tokenContractId.trim();
    if (!contractId) return setTokenMessage({ error: true, text: "Enter the contract ID" });
    if (armToken.trim().split(".").length !== 3) return setTokenMessage({ error: true, text: "The token should have 3 parts separated by dots (it starts with eyJ)" });
    setTokenBusy(true);
    setTokenMessage(null);
    try {
      const res = await putProviderToken(token, { workload: "tee", contractId }, armToken);
      setTokenMessage({ error: false, text: `Token saved for contract ${contractId}. It expires at ${res?.expiresAt || "its expiry time"}.` });
    } catch (err) {
      setTokenMessage({ error: true, text: err?.message || "Could not save the token" });
    } finally {
      // The short-lived token is not kept on the page once it has been sent.
      setArmToken("");
      setTokenBusy(false);
    }
  };

  const size = sizes.find(s => s.name === vmSize) || null;
  const sizeName = vmSize || DEFAULT_VM_SIZE;
  const policyRuleText = useMemo(() => policyRule(sizeName), [sizeName]);

  useEffect(() => {
    if (location.hash === "#token") {
      document.getElementById("token")?.scrollIntoView({ behavior: "smooth", block: "start" });
    }
  }, [location.hash]);

  // Prefill from the provider's saved TEE Azure setup (the one whose VM is TEE-VM).
  useEffect(() => {
    if (!token || !hasInfraRole) return;
    let cancelled = false;
    (async () => {
      try {
        const list = await listMyInfraPolicies(token);
        const candidates = (Array.isArray(list?.data) ? list.data : []).filter(i => i.provider === "azure");
        for (const item of candidates) {
          const res = await getInfrastructureDetails(token, item.item_id);
          const infra = res?.infrastructure;
          if (res?.status !== "SUCCESS" || infra?.azure?.vm_name !== VM_NAME) continue;
          if (cancelled) return;
          setExistingInfraId(item.item_id);
          setVmSize(infra.azure.vm_size || DEFAULT_VM_SIZE);
          break;
        }
      } catch {
        /* prefill is best-effort: the form still works blank */
      } finally {
        if (!cancelled) setLoadingExisting(false);
      }
    })();
    return () => { cancelled = true; };
  }, [token, hasInfraRole]);

  const canSave = hasInfraRole && !saving && !loadingExisting && !!size;

  const save = async () => {
    if (!canSave) return;
    setSaving(true);
    setError(null);
    setSaved(false);
    try {
      const infraId = existingInfraId || generateInfraId();
      const who = user.username || user.email;
      await submitPolicy(token, {
        policyId: `policy-infra-${crypto.randomUUID()}`,
        itemId: infraId,
        issuedBy: who,
        provider_id: `provider-${slugify(who)}`,
        provider_email: user.email,
        rules: {
          policy_type: "infra-provider",
          infrastructure: {
            id: infraId,
            name: "TEE Azure confidential VM",
            region: REGION,
            platform: { provider: "azure", deployment_model: "vm", execution_environment: "amd-sev-snp" },
            capacity: {
              cpu_cores: size.vcpus,
              ram_mb: size.ramGib * 1024,
              storage_gb: 0,
              node_count: 1,
              sgx_node_count: 0,
              max_concurrent_jobs: 1,
              instance_class: size.vmClass,
              instance_size: vmSize,
            },
            azure: {
              vm_name: VM_NAME,
              vm_size: vmSize,
              region: REGION,
              vnet_name: VNET_NAME,
              subnet_name: SUBNET_NAME,
            },
          },
          allowed_techniques: ["TEE"],
          allowed_roles: [],
          allowed_actions: ["provision", "terminate"],
          allow_remote_provisioning: true,
          allow_ephemeral_execution: true,
          restricted_to: [],
        },
      });
      setExistingInfraId(infraId);
      setSaved(true);
    } catch (e) {
      setError(e?.message || "Saving failed");
    } finally {
      setSaving(false);
    }
  };

  const formDisabled = !hasInfraRole || saving;
  const hint = { fontSize: "12px", color: "var(--text-light)", marginTop: "4px" };

  return (
    <div>
      <div className="page-header">
        <div className="page-header-title">
          <h3 className="section-title" style={{ marginBottom: 0 }}>Azure setup for TEE</h3>
          <div style={{ color: "var(--text-light)", fontSize: "14px" }}>
            Save your machine size once, then follow the steps.
          </div>
        </div>
        <div className="page-header-actions">
          <button
            className="btn btn-secondary"
            style={{ width: "auto" }}
            type="button"
            onClick={() => navigate(location.state?.returnTo || "/app/services/anon")}
          >
            Back
          </button>
        </div>
      </div>

      <div className="card" style={{ marginBottom: "18px", fontSize: "14px", lineHeight: 1.6 }}>
        This setup lets P3DX create and delete <strong>only one confidential VM</strong>, named <strong>{VM_NAME}</strong> of
        size <strong>{sizeName}</strong>, inside <strong>one resource group</strong> in your Azure. The VM's memory is
        encrypted by the CPU (AMD SEV-SNP), so neither Azure nor you can read the data it works on. It has a private IP
        only and connects to P3DX over a private network link. You do this <strong>once</strong>. A short-lived token is
        given per contract.
      </div>

      <div className="card" style={{ marginBottom: "18px" }}>
        <h3 className="section-title" style={{ marginTop: 0 }}>Your machine</h3>
        {!hasInfraRole ? (
          <div className="error-message" style={{ marginBottom: "12px" }}>
            You need the Infrastructure Provider role to save this.{" "}
            <Link to="/app/role-request">Request the role</Link>
          </div>
        ) : null}
        {error ? <div className="error-message" style={{ marginBottom: "12px" }}>{error}</div> : null}
        {saved ? (
          <div className="result-success-banner">
            <div className="result-success-text"><b>Saved.</b> <span>Now follow the steps below.</span></div>
          </div>
        ) : null}

        <div className="form-group" style={{ marginBottom: 0, maxWidth: "420px" }}>
          <label>Confidential VM size</label>
          <select
            className="select"
            value={vmSize}
            onChange={e => { setVmSize(e.target.value); setSaved(false); }}
            disabled={formDisabled}
          >
            <option value="">Select a size...</option>
            {sizes.map(sz => (
              <option key={sz.name} value={sz.name}>{sz.name}</option>
            ))}
          </select>
          {size ? (
            <div style={hint}>{size.vcpus} vCPUs, {size.ramGib} GiB RAM, AMD SEV-SNP</div>
          ) : null}
        </div>

        <div style={{ marginTop: "16px" }}>
          <button className="btn btn-primary" type="button" style={{ width: "auto" }} disabled={!canSave} onClick={save}>
            {saving ? "Saving..." : existingInfraId ? "Update" : "Save"}
          </button>
        </div>
      </div>

      <Step n={1} title="Create the resource group">
        <ol>
          <li>In the Azure portal open <strong>Resource groups</strong> and click <strong>+ Create</strong>.</li>
          <li>Choose your <strong>Subscription</strong>, a <strong>Resource group</strong> name (we suggest <code>{RG_SUGGESTION}</code>) and Region <strong>{REGION_LABEL}</strong>.</li>
          <li>Click <strong>Review + create</strong>, then <strong>Create</strong>.</li>
        </ol>
        <div>Use {REGION_LABEL}: the TEE VM image is available only there. P3DX finds your subscription and resource group automatically from the token.</div>
      </Step>

      <Step n={2} title="Create the network">
        <ol>
          <li>Open <strong>Virtual networks</strong> and click <strong>+ Create</strong>.</li>
          <li>Resource group: the one from Step 1. Name: <code>{VNET_NAME}</code>. Region: <strong>{REGION_LABEL}</strong>.</li>
          <li>On the <strong>IP addresses</strong> tab set the address space to <code>{ADDRESS_SUGGESTION}</code>, delete the default subnet and add a subnet named <code>{SUBNET_NAME}</code> with the same range.</li>
          <li>Click <strong>Review + create</strong>, then <strong>Create</strong>.</li>
        </ol>
        <div>
          The names must be exactly <code>{VNET_NAME}</code> and <code>{SUBNET_NAME}</code>. You may pick another range, but it
          must not overlap {NO_OVERLAP.map((r, i) => <span key={r}>{i ? ", " : ""}<code>{r}</code></span>)}, which P3DX uses.
        </div>
      </Step>

      <Step n={3} title="Give the network outbound internet">
        <ol>
          <li>Open <strong>NAT gateways</strong> and click <strong>+ Create</strong>. Resource group from Step 1, Region <strong>{REGION_LABEL}</strong>.</li>
          <li>On <strong>Outbound IP</strong> create a new public IP address.</li>
          <li>On <strong>Networking</strong> choose <code>{VNET_NAME}</code> and the subnet <code>{SUBNET_NAME}</code>.</li>
          <li>Click <strong>Review + create</strong>, then <strong>Create</strong>.</li>
        </ol>
        <div>The TEE VM needs to download the workload image. It has no public IP itself, so it goes out through the NAT gateway. Nothing can reach the VM from the internet.</div>
      </Step>

      <Step n={4} title="Allow P3DX to reach the VM">
        <ol>
          <li>Open <strong>Network security groups</strong> and click <strong>+ Create</strong> (resource group from Step 1, Region {REGION_LABEL}).</li>
          <li>In the new group open <strong>Inbound security rules</strong> and add two rules, both with Source <strong>IP Addresses</strong> <code>{P3DX_NETWORK}</code> and Action <strong>Allow</strong>:
            <ul>
              <li>Protocol <strong>UDP</strong>, destination port <code>{VXLAN_PORT}</code> (network tunnel for the workload)</li>
              <li>Protocol <strong>TCP</strong>, destination port <code>{AGENT_PORT}</code> (control channel to the VM)</li>
            </ul>
          </li>
          <li>Open <strong>Subnets</strong> in the group, click <strong>+ Associate</strong> and pick <code>{VNET_NAME}</code> / <code>{SUBNET_NAME}</code>.</li>
        </ol>
        <div>Only the P3DX network can open these two ports. Everything else stays closed.</div>
      </Step>

      <Step n={5} title="Create the custom role">
        <ol>
          <li>Open the resource group, then <strong>Access control (IAM)</strong>.</li>
          <li>Click <strong>+ Add</strong>, then <strong>Add custom role</strong>.</li>
          <li>Name: <code>{ROLE_NAME}</code>. Choose <strong>Start from scratch</strong>.</li>
          <li>Open the <strong>JSON</strong> tab and click <strong>Edit</strong>.</li>
          <li>Paste this inside <code>"actions": []</code>:</li>
        </ol>
        <CodeBlock text={ROLE_ACTIONS} />
        <p>
          The role can create and delete a VM, its disk and its network card, and use your subnet. It can also manage the
          network link (peering) between your network and P3DX. It cannot create public IPs or change your firewall.
        </p>
        <ol start={6}>
          <li>Click <strong>Save</strong>, then <strong>Review + create</strong>, then <strong>Create</strong>.</li>
          <li>Wait about 5 minutes.</li>
        </ol>
      </Step>

      <Step n={6} title="Restrict the resource group with a policy">
        <ol>
          <li>Open <strong>Policy</strong>, then <strong>Definitions</strong>, then <strong>+ Policy definition</strong>.</li>
          <li><strong>Definition location</strong>: your subscription. Name: <code>{POLICY_NAME}</code>. Category: <strong>Compute</strong> (use existing).</li>
          <li>Paste this into <strong>Policy rule</strong>:</li>
        </ol>
        <CodeBlock text={policyRuleText} />
        <ol start={4}>
          <li>Click <strong>Save</strong>.</li>
          <li>On the definition click <strong>Assign policy</strong>. For <strong>Scope</strong>, pick your subscription <em>and</em> the resource group from Step 1.</li>
          <li>Click <strong>Review + create</strong>, then <strong>Create</strong>.</li>
        </ol>
        <div>
          In plain words: any VM in that group that is not named <strong>{VM_NAME}</strong>, or is not of size{" "}
          <strong>{sizeName}</strong>, is blocked. So only one TEE runs at a time. It can take up to 30 minutes to start working.
        </div>
      </Step>

      <Step n={7} title="Register the app">
        <ol>
          <li>Open <strong>Microsoft Entra ID</strong>, then <strong>App registrations</strong>, then <strong>+ New registration</strong>.</li>
          <li>Name: <code>{APP_NAME}</code>. Click <strong>Register</strong>.</li>
          <li>Copy and save the <strong>Application (client) ID</strong> and the <strong>Directory (tenant) ID</strong>.</li>
        </ol>
      </Step>

      <Step n={8} title="Create the client secret">
        <ol>
          <li>Inside the app open <strong>Certificates &amp; secrets</strong>, then <strong>+ New client secret</strong>.</li>
          <li>Set <strong>Expires</strong> to <strong>24 months</strong>. Click <strong>Add</strong>.</li>
          <li><strong>Copy the Value right away.</strong> You can only see it once.</li>
        </ol>
        <div>Keep it safe: P3DX never asks for it.</div>
      </Step>

      <Step n={9} title="Attach the app to the resource group">
        <ol>
          <li>Open the resource group, then <strong>Access control (IAM)</strong>.</li>
          <li>Click <strong>+ Add</strong>, then <strong>Add role assignment</strong>.</li>
          <li>Choose <strong>{ROLE_NAME}</strong> and click <strong>Next</strong>.</li>
          <li>Click <strong>+ Select members</strong>, pick <strong>{APP_NAME}</strong> and click <strong>Select</strong>.</li>
          <li>Click <strong>Review + assign</strong>.</li>
        </ol>
        <div>The app now has access to this resource group only.</div>
      </Step>

      <Step n={10} title="Send P3DX your network ID">
        <div>Run this in <strong>Cloud Shell</strong> (Bash) and send the printed ID to the P3DX team:</div>
        <CodeBlock text={VNET_ID_CMD} />
        <div>
          P3DX uses it to link its network with yours (VNet peering), so the TEE VM can reach P3DX privately. The ID is not
          a secret: it only names your network.
        </div>
      </Step>

      <div className="card" id="token" style={{ marginBottom: "18px" }}>
        <h3 className="section-title" style={{ marginTop: 0 }}>For each contract: create a session token</h3>
        <div style={{ fontSize: "14px", lineHeight: 1.6 }}>
          Open <strong>Cloud Shell</strong> (the <strong>&gt;_</strong> icon at the top of the portal), choose <strong>Bash</strong>{" "}
          and run this. Replace the three <code>&lt;...&gt;</code> values with the IDs and secret you saved in Steps 7 and 8.
          <CodeBlock text={TOKEN_CMD} />
          The long text it prints (it starts with <code>eyJ...</code>) is your token. P3DX uses it to create {VM_NAME} in your
          resource group with the size you saved, and to delete it when the job ends.
        </div>
        <form onSubmit={giveToken} style={{ marginTop: "14px", display: "grid", gap: "8px", maxWidth: "640px" }}>
          <label style={{ fontSize: "14px" }}>
            Contract ID (the TEE contract that names your infrastructure)
            <input className="input" value={tokenContractId} onChange={e => setTokenContractId(e.target.value)} autoComplete="off" />
          </label>
          <label style={{ fontSize: "14px" }}>
            Token
            <textarea className="input" rows={3} value={armToken} onChange={e => setArmToken(e.target.value)} autoComplete="off" spellCheck={false} />
          </label>
          <div style={{ fontSize: "13px", color: "var(--text-light)" }}>
            The token goes only to the P3DX infra manager. It checks with the governance layer that the contract names your
            infrastructure; the governance layer never sees the token.
          </div>
          <div>
            <button type="submit" className="btn btn-primary" disabled={tokenBusy}>{tokenBusy ? "Saving…" : "Give token"}</button>
          </div>
          {tokenMessage && (
            <div style={{ fontSize: "14px", color: tokenMessage.error ? "var(--danger, #b42318)" : "var(--success, #067647)" }}>{tokenMessage.text}</div>
          )}
        </form>
      </div>

      <div className="card" style={{ marginBottom: "18px" }}>
        <h3 className="section-title" style={{ marginTop: 0 }}>Good to know</h3>
        <div className="table-wrap">
          <table className="table">
            <thead>
              <tr><th>Item</th><th>How long it lasts</th></tr>
            </thead>
            <tbody>
              <tr><td>Token</td><td>About 1 hour, then it stops working.</td></tr>
              <tr>
                <td>Secret</td>
                <td>Until its expiry date (24 months). Until then you can make new tokens by repeating the token step.</td>
              </tr>
            </tbody>
          </table>
        </div>
        <ul style={{ fontSize: "14px", lineHeight: 1.6 }}>
          <li>
            To stop access early: resource group → <strong>Access control (IAM)</strong> → <strong>Role assignments</strong> →
            remove <strong>{APP_NAME}</strong>.
          </li>
          <li>
            To make sure no new tokens can be made: <strong>Entra ID</strong> → <strong>App registrations</strong> →{" "}
            <strong>{APP_NAME}</strong> → <strong>Delete</strong>.
          </li>
          <li>The VM, network card and disk are deleted after each job. The network, NAT gateway and firewall stay.</li>
        </ul>
      </div>
    </div>
  );
}
