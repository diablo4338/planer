import { useQuery } from "@tanstack/react-query";
import { CalendarCheck2, LogIn, MoonStar } from "lucide-react";
import { Toaster } from "sonner";
import { Button } from "./components/ui/button";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuTrigger,
} from "./components/ui/dropdown-menu";
import { Skeleton } from "./components/ui/skeleton";
import { noticeKey } from "./query";
import { ErrorNotice } from "./task-ui";
import { useTheme } from "./theme";
import { ThemeOptions, Workspace } from "./workspace";
import { useSession } from "./use-session";

export function App() {
  const { session, logout, logoutPending } = useSession();
  const theme = useTheme();
  const notice = useQuery({
    queryKey: noticeKey,
    queryFn: () => false,
    enabled: false,
  });
  return (
    <>
      {session.data ? (
        <Workspace
          key={session.data.generation}
          session={session.data}
          theme={theme}
          logout={logout}
          logoutPending={logoutPending}
          authWarning={session.isError}
        />
      ) : (
        <main className="auth-shell">
          <div className="auth-theme">
            <DropdownMenu>
              <DropdownMenuTrigger asChild>
                <Button
                  size="icon"
                  variant="ghost"
                  aria-label="Тема оформления"
                >
                  <MoonStar aria-hidden="true" />
                </Button>
              </DropdownMenuTrigger>
              <DropdownMenuContent align="end">
                <ThemeOptions {...theme} />
              </DropdownMenuContent>
            </DropdownMenu>
          </div>
          <section className="auth-form" aria-labelledby="app-title">
            <div className="brand-icon">
              <CalendarCheck2 aria-hidden="true" size={24} />
            </div>
            <h1 id="app-title" translate="no">
              Family Plan
            </h1>
            {session.isPending ? (
              <div className="auth-check" role="status">
                <span>Проверяем сеанс…</span>
                <Skeleton className="h-11 motion-reduce:animate-none" />
              </div>
            ) : session.isError ? (
              <ErrorNotice
                error={session.error}
                retry={() => {
                  void session.refetch();
                }}
              />
            ) : (
              <>
                <p>Общие проекты и задачи семьи</p>
                {notice.data && (
                  <p role="status" className="login-notice">
                    Сеанс закончился. Войдите снова.
                  </p>
                )}
                <Button asChild className="google-button">
                  <a href="/api/auth/google">
                    <LogIn aria-hidden="true" />
                    Войти через Google
                  </a>
                </Button>
                <p className="access-note">
                  Доступ для приглашённых аккаунтов.
                </p>
              </>
            )}
          </section>
        </main>
      )}
      <Toaster theme={theme.theme} position="top-center" />
    </>
  );
}
