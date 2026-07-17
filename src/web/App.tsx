import { useState } from "react";
import { Sidebar, type PageId } from "./components/Sidebar.js";
import { DashboardPage } from "./pages/DashboardPage.js";
import { PlatformsPage } from "./pages/PlatformsPage.js";

export function App() {
  const [page, setPage] = useState<PageId>("dashboard");
  return (
    <div className="flex h-screen bg-zinc-100 text-zinc-900">
      <Sidebar current={page} onNavigate={setPage} />
      <main className="min-w-0 flex-1 overflow-y-auto">
        {page === "dashboard" ? <DashboardPage /> : <PlatformsPage />}
      </main>
    </div>
  );
}
