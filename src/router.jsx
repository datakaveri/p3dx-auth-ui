import { createBrowserRouter } from "react-router-dom";
import Login from "./pages/Login";
import Register from "./pages/Register";
import AppShell from "./pages/AppShell";
import UserDashboard from "./pages/UserDashboard";
import FederatedLearningDashboard from "./pages/FederatedLearningDashboard";
import RoleRequest from "./pages/RoleRequest";
import FederatedLearning from "./pages/FederatedLearning";
import FlInfraSetup from "./pages/FlInfraSetup";
import TeeInfraSetup from "./pages/TeeInfraSetup";
import FlOutput from "./pages/FlOutput";
import FlOrchestrator from "./pages/FlOrchestrator";
import FL_Orchestrator from "./pages/fl_orchestrator/FL_Orchestrator";
import AdminDashboard from "./pages/AdminDashboard";
import ServicesLanding from "./pages/ServicesLanding";
import ProjectsList from "./pages/ProjectsList";
import PolicyForm from "./pages/PolicyForm";
import InfraPolicyForm from "./pages/InfraPolicyForm";
import MyInfraDashboard from "./pages/MyInfraDashboard";
import MyDatasetsDashboard from "./pages/MyDatasetsDashboard";
import MyContractsDashboard from "./pages/MyContractsDashboard";
import MyAuditDashboard from "./pages/MyAuditDashboard";
import WorkloadForm from "./pages/WorkloadForm";
import ProtectedRoute from "./components/ProtectedRoute";

export const router = createBrowserRouter([
  { path: "/", element: <Login /> },
  { path: "/login", element: <Login /> },
  { path: "/register", element: <Register /> },
  {
    path: "/app",
    element: (
      <ProtectedRoute>
        <AppShell />
      </ProtectedRoute>
    ),
    children: [
      { index: true, element: <div /> },
      { path: "role-request", element: <RoleRequest /> },
      { path: "services", element: <ServicesLanding /> },
      { path: "projects", element: <ProjectsList /> },
      { path: "services/anon", element: <UserDashboard /> },
      { path: "services/anon/infra-setup", element: <TeeInfraSetup /> },
      { path: "services/fl", element: <FederatedLearningDashboard /> },
      { path: "services/fl/infra-setup", element: <FlInfraSetup /> },
      { path: "services/fl/federated-learning", element: <FederatedLearning /> },
      { path: "services/fl/federated-learning/output/:submissionId", element: <FlOutput /> },
      { path: "services/fl/orchestrator", element: <FlOrchestrator /> },
      { path: "services/fl/orchestrator/:submissionId", element: <FlOrchestrator /> },
      { path: "services/fl/run/:submissionId", element: <FlOrchestrator viewAs="owner" /> },
      { path: "services/smpc", element: <UserDashboard /> },
      { path: "services/dp", element: <UserDashboard /> },
      { path: "services/policies", element: <PolicyForm /> },
      { path: "services/policies/my", element: <MyDatasetsDashboard /> },
      { path: "services/policies/edit/:itemId", element: <PolicyForm /> },
      { path: "services/contracts", element: <MyContractsDashboard /> },
      { path: "services/audit", element: <MyAuditDashboard /> },
      { path: "services/infra-policy", element: <InfraPolicyForm /> },
      { path: "services/infra-policy/my", element: <MyInfraDashboard /> },
      { path: "services/infra-policy/edit/:itemId", element: <InfraPolicyForm /> },
      { path: "services/run", element: <WorkloadForm /> },
      { path: "admin", element: <AdminDashboard /> },
      { path: "orchestrator", element: <FL_Orchestrator /> },
    ],
  },
]);
