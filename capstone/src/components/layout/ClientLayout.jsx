import { Suspense } from "react";
import { NavLink, Outlet, useLocation, useNavigate } from "react-router-dom";
import { Topbar } from "./Topbar";
import { LoadingState } from "../common/UiStates";
import { useAuth } from "../../context/AuthContext";
import { BrandMark } from "../brand/Brand";

const PAGES = {
  "/client/dashboard": ["Overview", "Your strikes and recent activity"],
  "/client/logs": ["My Logs", "Your table sessions and incidents"],
  "/client/violations": ["My Violations", "Your confirmed violations"],
  "/client/profile": ["My Profile", "Account and password"]
};

const LINKS = [
  ["/client/dashboard", "Overview", "ti-layout-dashboard"],
  ["/client/logs", "Logs", "ti-list"],
  ["/client/violations", "Violations", "ti-alert-triangle"],
  ["/client/profile", "Profile", "ti-user-circle"]
];

// Shell for the client portal: top header with navigation, then the page.
export default function ClientLayout() {
  const { logout } = useAuth();
  const navigate = useNavigate();
  const location = useLocation();
  const [title, subtitle] = PAGES[location.pathname] || ["Client Portal", ""];

  const signOut = async () => {
    await logout();
    navigate("/", { replace: true });
  };

  return (
    <div className="client-shell">
      <header className="client-header">
        <div className="client-header-inner">
          <BrandMark />
          <nav className="client-nav" aria-label="Client navigation">
            {LINKS.map(([to, label, icon]) => (
              <NavLink key={to} to={to} className={({ isActive }) => `nav-item ${isActive ? "active" : ""}`}>
                <i className={`ti ${icon}`} aria-hidden="true" /> {label}
              </NavLink>
            ))}
          </nav>
          <button type="button" className="btn btn-sm btn-danger" onClick={signOut}><i className="ti ti-logout" /> Sign out</button>
        </div>
      </header>
      <main className="client-main page">
        <Topbar title={title} subtitle={subtitle} />
        <Suspense fallback={<LoadingState label="Loading page..." />}>
          <Outlet />
        </Suspense>
      </main>
    </div>
  );
}
