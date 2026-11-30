import { useEffect, useMemo, useState } from "react";
import { Link, useLocation, useNavigate, useOutletContext } from "react-router-dom";
import { listMyInfraPolicies, submitPolicy } from "../api/policies";
import { getInfrastructureDetails } from "../api/roleRequests";
import { getClassesForProvider, getSizesForClass, getSizeByName } from "../data/instanceSizeData";
import "../styles/notifications.css";

export const VM_NAME = "FL-VM";
export const DEFAULT_VM_CLASS = "B";
export const DEFAULT_VM_SIZE = "Standard_B2s_v2";
export const ROLE_NAME = "VM Create Delete Only";
export const APP_NAME = "p3dx-fl-vm-creator";
export const RG_SUGGESTION = "p3dx-fl-rg";
const POLICY_NAME = "P3DX FL VM restriction";
const GUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const RG_RE = /^[-\w._()]{1,90}$/;

// Same helpers as InfraPolicyForm.jsx (gov_layer derives the same provider id).
function slugify(s) {
  return String(s || "unknown").toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/(^-|-$)/g, "");
}

// infra-<YYYYMMDD>-<8-char base36>
function generateInfraId() {
  const datePart = new Date().toISOString().slice(0, 10).replace(/-/g, "");
  const alphabet = "0123456789abcdefghijklmnopqrstuvwxyz";
  const limit = 256 - (256 % alphabet.length);
  let suffix = "";
  const buf = new Uint8Array(1);
  while (suffix.length < 8) {
    crypto.getRandomValues(buf);
    if (buf[0] < limit) suffix += alphabet[buf[0] % alphabet.length];
  }
  return `infra-${datePart}-${suffix}`;
}

const ROLE_ACTIONS = `"Microsoft.Resources/subscriptions/resourceGroups/read",
"Microsoft.Resources/deployments/*",
"Microsoft.Compute/virtualMachines/read",
"Microsoft.Compute/virtualMachines/write",
"Microsoft.Compute/virtualMachines/delete",
"Microsoft.Compute/disks/read",
"Microsoft.Compute/disks/write",
"Microsoft.Compute/disks/delete",
"Microsoft.Network/virtualNetworks/read",
"Microsoft.Network/virtualNetworks/write",
"Microsoft.Network/virtualNetworks/delete",
"Microsoft.Network/virtualNetworks/subnets/read",
"Microsoft.Network/virtualNetworks/subnets/write",
"Microsoft.Network/virtualNetworks/subnets/join/action",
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

function CodeBlock({ text }) {
  const [copied, setCopied] = useState(false);
  const copy = async () => {
    try {
      await navigator.clipboard.writeText(text);
      setCopied(true);
      setTimeout(() => setCopied(false), 1500);
    } catch {
      /* clipboard unavailable: the text is still selectable */
    }
  };
  return (
    <div style={{ position: "relative", margin: "8px 0 12px" }}>
      <pre
        style={{
          margin: 0, padding: "12px", paddingRight: "80px", overflowX: "auto",
          background: "rgba(127,127,127,0.12)", borderRadius: "6px",
          fontFamily: "monospace", fontSize: "12px", whiteSpace: "pre",
        }}
      >
        {text}
      </pre>
      <button
        type="button"
        className="btn btn-secondary"
        style={{ position: "absolute", top: "8px", right: "8px", width: "auto", padding: "4px 10px", fontSize: "12px" }}
        onClick={copy}
      >
        {copied ? "Copied" : "Copy"}
      </button>
    </div>
  );
}

function Step({ n, title, children }) {
  return (
    <div className="card" style={{ marginBottom: "18px" }}>
      <h3 className="section-title" style={{ marginTop: 0 }}>Step {n}: {title}</h3>
      <div style={{ fontSize: "14px", lineHeight: 1.6 }}>{children}</div>
    </div>
  );
}

export default function FlInfraSetup() {
  const { user, token } = useOutletContext();
  const navigate = useNavigate();
  const location = useLocation();

  const hasInfraRole = useMemo(() => (user?.roles || []).includes("infra_provider"), [user]);

  const [vmClass, setVmClass] = useState(DEFAULT_VM_CLASS);
  const [vmSize, setVmSize] = useState(DEFAULT_VM_SIZE);
  const [subscriptionId, setSubscriptionId] = useState("");
  const [resourceGroup, setResourceGroup] = useState("");
  // Reused on save so the new policy supersedes the saved one.
  const [existingInfraId, setExistingInfraId] = useState(null);
  const [loadingExisting, setLoadingExisting] = useState(true);
  const [saving, setSaving] = useState(false);
  const [saved, setSaved] = useState(false);
  const [error, setError] = useState(null);

  const size = getSizeByName("azure", vmClass, vmSize);
  const sizeName = vmSize || DEFAULT_VM_SIZE;
  const policyRuleText = useMemo(() => policyRule(sizeName), [sizeName]);

  useEffect(() => {
    if (location.hash === "#token") {
      document.getElementById("token")?.scrollIntoView({ behavior: "smooth", block: "start" });
    }
  }, [location.hash]);

  // Prefill from the provider's saved FL Azure machine, if any. The list only
  // has summaries, so each Azure entry's detail (rules.infrastructure) is read
  // and the one with an `azure` block is used.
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
          if (res?.status !== "SUCCESS" || !infra?.azure) continue;
          if (cancelled) return;
          setExistingInfraId(item.item_id);
          if (infra.capacity?.instance_class) setVmClass(infra.capacity.instance_class);
          setVmSize(infra.azure.vm_size || infra.capacity?.instance_size || DEFAULT_VM_SIZE);
          setSubscriptionId(infra.azure.subscription_id || "");
          setResourceGroup(infra.azure.resource_group || "");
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

  const sub = subscriptionId.trim();
  const rg = resourceGroup.trim();
  const subInvalid = sub !== "" && !GUID_RE.test(sub);
  const rgInvalid = rg !== "" && !RG_RE.test(rg);
  const canSave = hasInfraRole && !saving && !loadingExisting && !!size && GUID_RE.test(sub) && RG_RE.test(rg);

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
            name: "FL Azure VM",
            region: "",
            platform: { provider: "azure", deployment_model: "vm", execution_environment: "" },
            capacity: {
              cpu_cores: size.vcpus,
              ram_mb: size.ramGib * 1024,
              storage_gb: 0,
              node_count: 1,
              sgx_node_count: 0,
              max_concurrent_jobs: 1,
              instance_class: vmClass,
              instance_size: vmSize,
            },
            azure: { subscription_id: sub, resource_group: rg, vm_name: VM_NAME, vm_size: vmSize },
          },
          allowed_techniques: ["FL"],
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
          <h3 className="section-title" style={{ marginBottom: 0 }}>Azure setup for federated learning</h3>
          <div style={{ color: "var(--text-light)", fontSize: "14px" }}>
            Save your machine and Azure details once, then follow the steps.
          </div>
        </div>
        <div className="page-header-actions">
          <button
            className="btn btn-secondary"
            style={{ width: "auto" }}
            type="button"
            onClick={() => navigate(location.state?.returnTo || "/app/services/fl")}
          >
            Back
          </button>
        </div>
      </div>

      <div className="card" style={{ marginBottom: "18px", fontSize: "14px", lineHeight: 1.6 }}>
        This setup lets P3DX create and delete <strong>only one VM</strong>, named <strong>{VM_NAME}</strong> of size{" "}
        <strong>{sizeName}</strong>, inside <strong>one resource group</strong> in your Azure. It can't touch anything else.
        You do this <strong>once</strong>. A short-lived token is given per session when you sign the contract.
      </div>

      <div className="card" style={{ marginBottom: "18px" }}>
        <h3 className="section-title" style={{ marginTop: 0 }}>Your machine and Azure details</h3>
        {!hasInfraRole ? (
          <div className="error-message" style={{ marginBottom: "12px" }}>
            You need the Infrastructure Provider role to save this.{" "}
            <Link to="/app/role-request">Request the role</Link>
          </div>
        ) : null}
        {error ? <div className="error-message" style={{ marginBottom: "12px" }}>{error}</div> : null}
        {saved ? (
          <div className="result-success-banner">
            <div className="result-success-text"><b>Saved.</b> <span>You can now take part in FL sessions.</span></div>
          </div>
        ) : null}

        <div style={{ fontWeight: 600, marginBottom: "8px" }}>Your machine</div>
        <div className="grid">
          <div className="form-group" style={{ marginBottom: 0 }}>
            <label>Class</label>
            <select
              className="select"
              value={vmClass}
              onChange={e => { setVmClass(e.target.value); setVmSize(""); setSaved(false); }}
              disabled={formDisabled}
            >
              <option value="">Select a class...</option>
              {getClassesForProvider("azure").map(c => (
                <option key={c} value={c}>{c}</option>
              ))}
            </select>
          </div>
          <div className="form-group" style={{ marginBottom: 0 }}>
            <label>Size</label>
            <select
              className="select"
              value={vmSize}
              onChange={e => { setVmSize(e.target.value); setSaved(false); }}
              disabled={formDisabled || !vmClass}
            >
              <option value="">Select a size...</option>
              {getSizesForClass("azure", vmClass).map(sz => (
                <option key={sz.name} value={sz.name}>{sz.name}</option>
              ))}
            </select>
            {size ? (
              <div style={hint}>{size.vcpus} vCPUs, {size.ramGib} GiB RAM</div>
            ) : null}
          </div>
        </div>

        <div style={{ fontWeight: 600, margin: "16px 0 8px" }}>Azure details</div>
        <div className="grid">
          <div className="form-group" style={{ marginBottom: 0 }}>
            <label>Subscription ID</label>
            <input
              className="input"
              placeholder="00000000-0000-0000-0000-000000000000"
              autoComplete="off"
              disabled={formDisabled}
              value={subscriptionId}
              onChange={e => { setSubscriptionId(e.target.value); setSaved(false); }}
            />
            {subInvalid ? (
              <div className="error-message" style={{ marginTop: "4px" }}>Must be a GUID like 00000000-0000-0000-0000-000000000000</div>
            ) : (
              <div style={hint}>From Step 1 below.</div>
            )}
          </div>
          <div className="form-group" style={{ marginBottom: 0 }}>
            <label>Resource group</label>
            <input
              className="input"
              placeholder={RG_SUGGESTION}
              autoComplete="off"
              disabled={formDisabled}
              value={resourceGroup}
              onChange={e => { setResourceGroup(e.target.value); setSaved(false); }}
            />
            {rgInvalid ? (
              <div className="error-message" style={{ marginTop: "4px" }}>Use 1 to 90 letters, digits, hyphens, underscores, periods or parentheses</div>
            ) : (
              <div style={hint}>The name you chose in Step 1 below.</div>
            )}
          </div>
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
          <li>Choose your <strong>Subscription</strong>, a <strong>Resource group</strong> name (we suggest <code>{RG_SUGGESTION}</code>) and a <strong>Region</strong>.</li>
          <li>Click <strong>Review + create</strong>, then <strong>Create</strong>.</li>
          <li>Enter your <strong>Subscription ID</strong> and the <strong>resource group name</strong> in the form above and save.</li>
        </ol>
      </Step>

      <Step n={2} title="Create the custom role">
        <ol>
          <li>Open the resource group, then <strong>Access control (IAM)</strong>.</li>
          <li>Click <strong>+ Add</strong>, then <strong>Add custom role</strong>.</li>
          <li>Name: <code>{ROLE_NAME}</code>. Choose <strong>Start from scratch</strong>.</li>
          <li>Open the <strong>JSON</strong> tab and click <strong>Edit</strong>.</li>
          <li>Paste this inside <code>"actions": []</code>:</li>
        </ol>
        <CodeBlock text={ROLE_ACTIONS} />
        <ol start={6}>
          <li>Click <strong>Save</strong>, then <strong>Review + create</strong>, then <strong>Create</strong>.</li>
          <li>Wait about 5 minutes.</li>
        </ol>
      </Step>

      <Step n={3} title="Restrict the resource group with a policy">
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
          <strong>{sizeName}</strong>, is blocked. It can take up to 30 minutes to start working.
        </div>
      </Step>

      <Step n={4} title="Register the app">
        <ol>
          <li>Open <strong>Microsoft Entra ID</strong>, then <strong>App registrations</strong>, then <strong>+ New registration</strong>.</li>
          <li>Name: <code>{APP_NAME}</code>. Click <strong>Register</strong>.</li>
          <li>Copy and save the <strong>Application (client) ID</strong> and the <strong>Directory (tenant) ID</strong>.</li>
        </ol>
      </Step>

      <Step n={5} title="Create the client secret">
        <ol>
          <li>Inside the app open <strong>Certificates &amp; secrets</strong>, then <strong>+ New client secret</strong>.</li>
          <li>Set <strong>Expires</strong> to <strong>24 months</strong> (the portal suggests 6 months, so change it). Click <strong>Add</strong>.</li>
          <li><strong>Copy the Value right away.</strong> You can only see it once.</li>
        </ol>
        <div>Keep it safe: P3DX never asks for it.</div>
      </Step>

      <Step n={6} title="Attach the app to the resource group">
        <ol>
          <li>Open the resource group, then <strong>Access control (IAM)</strong>.</li>
          <li>Click <strong>+ Add</strong>, then <strong>Add role assignment</strong>.</li>
          <li>Choose <strong>{ROLE_NAME}</strong> and click <strong>Next</strong>.</li>
          <li>Click <strong>+ Select members</strong>, pick <strong>{APP_NAME}</strong> and click <strong>Select</strong>.</li>
          <li>Click <strong>Review + assign</strong>.</li>
        </ol>
        <div>The app now has access to this resource group only.</div>
      </Step>

      <div className="card" id="token" style={{ marginBottom: "18px" }}>
        <h3 className="section-title" style={{ marginTop: 0 }}>At contract signing: create a session token</h3>
        <div style={{ fontSize: "14px", lineHeight: 1.6 }}>
          When you sign an FL contract, open <strong>Cloud Shell</strong> (the <strong>&gt;_</strong> icon at the top of the
          portal), choose <strong>Bash</strong> and run this. Replace the three <code>&lt;...&gt;</code> values with the IDs
          and secret you saved in Steps 4 and 5.
          <CodeBlock text={TOKEN_CMD} />
          The long text it prints (it starts with <code>eyJ...</code>) is your token. Paste only the token into the signing form. Your subscription and resource group are
          taken from what you saved above.
        </div>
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
        </ul>
      </div>
    </div>
  );
}
