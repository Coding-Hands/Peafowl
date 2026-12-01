import { useEffect } from "react";
import { Group, Panel, Separator } from "react-resizable-panels";
import { useApp } from "./store/app";
import { useCloseGuard, useGlobalShortcuts, useThemeClass } from "./hooks";
import { CloneDialog } from "./components/CloneDialog";
import { CloseTabDialog } from "./components/CloseTabDialog";
import { ImportDialog } from "./components/ImportDialog";
import { InteropImportDialog } from "./components/InteropImportDialog";
import { CurlImportDialog } from "./components/CurlImportDialog";
import { ExportDialog } from "./components/ExportDialog";
import { SpecSyncDialog } from "./components/SpecSyncDialog";
import { IdentityDialog, IncomingBanner, PullGuardDialog, QuickCommitDialog, UnsavedCommitDialog } from "./components/GitQuickDialogs";
import { MoveDialog } from "./components/MoveDialog";
import { NamePromptDialog } from "./components/NamePromptDialog";
import { Sidebar } from "./components/Sidebar";
import { SnippetDialog } from "./components/SnippetDialog";
import { CommandPalette } from "./components/CommandPalette";
import { ErrorBanner } from "./components/ErrorBanner";
import { InitWorkspaceDialog } from "./components/InitWorkspaceDialog";
import { SettingsDialog } from "./components/SettingsDialog";
import { TabBar, TabContent } from "./components/Tabs";
import { TopBar } from "./components/TopBar";
import { UpdateBanner } from "./components/UpdateBanner";
import { WelcomeScreen } from "./components/WelcomeScreen";

const MAIN_LAYOUT = "main";

export default function App() {
  const settingsLoaded = useApp((s) => s.settings !== null);
  const hasWorkspace = useApp((s) => s.workspace !== null);
  const loadSettings = useApp((s) => s.loadSettings);

  useThemeClass();
  useGlobalShortcuts();
  useCloseGuard();

  useEffect(() => {
    void loadSettings();
  }, [loadSettings]);

  return (
    <div className="flex h-full flex-col">
      <TopBar />
      <UpdateBanner />
      {hasWorkspace && <IncomingBanner />}
      <ErrorBanner />
      <main className="min-h-0 flex-1">
        {/* Wait for settings so the saved panel layout is applied on first render. */}
        {settingsLoaded && (hasWorkspace ? <WorkspaceView /> : <WelcomeScreen />)}
      </main>
      <CommandPalette />
      <SettingsDialog />
      <InitWorkspaceDialog />
      <SnippetDialog />
      <CloseTabDialog />
      <NamePromptDialog />
      <MoveDialog />
      <CloneDialogHost />
      <ImportDialog />
      <InteropImportDialog />
      <CurlImportDialog />
      <ExportDialog />
      <SpecSyncDialog />
      <QuickCommitDialog />
      <IdentityDialog />
      <PullGuardDialog />
      <UnsavedCommitDialog />
    </div>
  );
}

function CloneDialogHost() {
  const open = useApp((s) => s.cloneOpen);
  const setOpen = useApp((s) => s.setCloneOpen);
  return <CloneDialog open={open} onClose={() => setOpen(false)} />;
}

function WorkspaceView() {
  const savedLayout = useApp((s) => s.settings?.panelLayouts[MAIN_LAYOUT]);
  const savePanelLayout = useApp((s) => s.savePanelLayout);

  return (
    <Group
      id={MAIN_LAYOUT}
      orientation="horizontal"
      defaultLayout={savedLayout}
      onLayoutChanged={(layout, meta) => {
        if (meta.isUserInteraction) void savePanelLayout(MAIN_LAYOUT, meta.requestedLayout ?? layout);
      }}
      className="h-full"
    >
      <Panel id="sidebar" defaultSize="22" minSize={180} maxSize="45" className="bg-surface">
        <Sidebar />
      </Panel>
      <Separator />
      <Panel id="content" minSize="40">
        <div className="flex h-full flex-col">
          <TabBar />
          <div className="min-h-0 flex-1">
            <TabContent />
          </div>
        </div>
      </Panel>
    </Group>
  );
}
