import { useEffect, useState } from "react";
import { useLocation, useNavigate } from "react-router-dom";
import "../styles/notifications.css";

export const VM_NAME = "FL-VM";
export const VM_SIZE = "Standard_B2s_v2";
export const ROLE_NAME = "VM Create Delete Only";
export const APP_NAME = "p3dx-fl-vm-creator";
export const RG_SUGGESTION = "p3dx-fl-rg";
const POLICY_NAME = "P3DX FL VM restriction";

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

const POLICY_RULE = `{
  "mode": "Indexed",
  "policyRule": {
    "if": {
      "allOf": [
        { "field": "type", "equals": "Microsoft.Compute/virtualMachines" },
        { "anyOf": [
          { "field": "name", "notEquals": "${VM_NAME}" },
          { "field": "Microsoft.Compute/virtualMachines/sku.name", "notEquals": "${VM_SIZE}" }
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
  const navigate = useNavigate();
  const location = useLocation();

  useEffect(() => {
    if (location.hash === "#token") {
      document.getElementById("token")?.scrollIntoView({ behavior: "smooth", block: "start" });
    }
  }, [location.hash]);

  return (
    <div>
      <div className="page-header">
        <div className="page-header-title">
          <h3 className="section-title" style={{ marginBottom: 0 }}>Azure setup for federated learning</h3>
          <div style={{ color: "var(--text-light)", fontSize: "14px" }}>
            A one-time setup in your own Azure account.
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
        <strong>{VM_SIZE}</strong>, inside <strong>one resource group</strong> in your Azure. It can't touch anything else.
        You do this <strong>once</strong>. A short-lived token is given per session when you sign the contract.
      </div>

      <Step n={1} title="Create the resource group">
        <ol>
          <li>In the Azure portal open <strong>Resource groups</strong> and click <strong>+ Create</strong>.</li>
          <li>Choose your <strong>Subscription</strong>, a <strong>Resource group</strong> name (we suggest <code>{RG_SUGGESTION}</code>) and a <strong>Region</strong>.</li>
          <li>Click <strong>Review + create</strong>, then <strong>Create</strong>.</li>
          <li>Save your <strong>Subscription ID</strong> and the <strong>resource group name</strong>. You will need them at contract signing.</li>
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
        <CodeBlock text={POLICY_RULE} />
        <ol start={4}>
          <li>Click <strong>Save</strong>.</li>
          <li>On the definition click <strong>Assign policy</strong>. For <strong>Scope</strong>, pick your subscription <em>and</em> the resource group from Step 1.</li>
          <li>Click <strong>Review + create</strong>, then <strong>Create</strong>.</li>
        </ol>
        <div>
          In plain words: any VM in that group that is not named <strong>{VM_NAME}</strong>, or is not of size{" "}
          <strong>{VM_SIZE}</strong>, is blocked. It can take up to 30 minutes to start working.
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
          The long text it prints (it starts with <code>eyJ...</code>) is your token. Paste it, with your{" "}
          <strong>Subscription ID</strong> and <strong>resource group name</strong>, into the signing form.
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
