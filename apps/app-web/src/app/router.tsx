import { Navigate, Route, Routes } from "react-router-dom";
import { HomePage } from "../features/home/home-page.js";
import { WorkspacePage } from "../features/workspace/workspace-page.js";
import { PublicSharePage } from "../features/sharing/public-share-page.js";
import { RecoveryPage } from "../features/recovery/recovery-page.js";

export function AppRoutes() {
    return (
        <Routes>
            <Route path="/" element={<HomePage />} />
            <Route path="/projects/:projectId" element={<WorkspacePage />} />
            <Route path="/s/:shareToken" element={<PublicSharePage />} />
            <Route path="/recover" element={<RecoveryPage />} />
            <Route path="*" element={<Navigate to="/" replace />} />
        </Routes>
    );
}
