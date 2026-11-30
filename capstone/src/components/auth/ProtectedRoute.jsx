import { Navigate, useLocation } from "react-router-dom";
import { useAuth } from "../../context/AuthContext";
import { LoadingState } from "../common/UiStates";
import { loginFor, redirectForWrongRole } from "../../utils/routes";

export function ProtectedRoute({ children, role = "admin" }) {
  const { status, role: currentRole } = useAuth();
  const location = useLocation();

  if (status === "checking") {
    return (
      <div className="auth-shell">
        <LoadingState label="Checking your session..." />
      </div>
    );
  }
  if (status !== "authenticated") {
    return <Navigate to={loginFor(role)} replace state={{ from: location }} />;
  }
  // A client who types an admin address (or the reverse) goes to their own dashboard.
  const elsewhere = redirectForWrongRole(currentRole, role);
  if (elsewhere) return <Navigate to={elsewhere} replace />;
  return children;
}
