import { Navigate } from "react-router-dom";
import { useAuth } from "../../context/AuthContext";
import { LoadingState } from "../common/UiStates";
import { homeFor } from "../../utils/routes";

export function PublicOnly({ children }) {
  const { status, role } = useAuth();
  if (status === "checking") return <div className="auth-shell"><LoadingState label="Checking your session…" /></div>;
  if (status === "authenticated") return <Navigate to={homeFor(role)} replace />;
  return children;
}
