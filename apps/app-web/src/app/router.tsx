import { Navigate, Route, Routes } from "react-router-dom";
import { HomePage } from "../features/home/home-page.js";
import { WorkspacePage } from "../features/workspace/workspace-page.js";
import type { WorkspaceState } from "../features/workspace/types/workspace-model.js";
import { PublicSharePage } from "../features/sharing/public-share-page.js";
import { RecoveryPage } from "../features/recovery/recovery-page.js";

export interface AppRoutesProps {
    /** Test-only fixture; production routes always load live data. */
    workspaceFixture?: WorkspaceState;
}

export function AppRoutes({ workspaceFixture }: AppRoutesProps = {}) {
    return (
        <Routes>
            <Route path="/" element={<HomePage />} />
            <Route
                path="/projects/:projectId"
                element={<WorkspacePage initialState={workspaceFixture} />}
            />
            <Route path="/s/:shareToken" element={<PublicSharePage />} />
            <Route path="/recover" element={<RecoveryPage />} />
            <Route path="*" element={<Navigate to="/" replace />} />
        </Routes>
    );
}
