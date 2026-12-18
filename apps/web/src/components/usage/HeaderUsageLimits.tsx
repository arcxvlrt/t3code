import { useAtomValue } from "@effect/atom-react";
import { useNavigate } from "@tanstack/react-router";
import { refreshUsageLimits } from "@t3tools/client-runtime/state/usage";
import { normalizeProviderAccentColor } from "@t3tools/client-runtime/state/provider-instance-display";
import {
  collectHttpQuotaSources,
  collectLimitAccounts,
  collectLimitPools,
  displayLimitWindows,
  remainingPercent,
  type LimitAccount,
  type LimitPool,
  type LimitPoolWindow,
} from "@t3tools/shared/usageLimits";
import { formatResetsIn } from "@t3tools/shared/usageLimitsCopy";
import { ExternalLinkIcon, GaugeIcon } from "lucide-react";
import { useGT, useMessages } from "gt-react";
import { memo, useState } from "react";

import { useNowMinute } from "../../hooks/useNowMinute";
import { cn } from "../../lib/utils";
import { environmentPresentations } from "../../state/presentation";
import { serverEnvironment } from "../../state/server";
import { useAtomCommand } from "../../state/use-atom-command";
import { ProviderInstanceIcon } from "../chat/ProviderInstanceIcon";
import { providerClients } from "../settings/providerDriverMeta";
import { Button } from "../ui/button";
import { Popover, PopoverPopup, PopoverTrigger } from "../ui/popover";
import { RefreshIcon } from "../ui/refresh-icon";
import { barColor } from "./UsageLimits";

interface HeaderQuotaSummary {
  readonly key: string;
  readonly label: string;
  readonly badgeName?: string | undefined;
  readonly driver: LimitPool["driver"] | null;
  readonly accentColor?: string | undefined;
  readonly remaining: number;
  readonly resetsIn: string | null;
  readonly windowLabel: string;
  readonly windows: ReadonlyArray<{
    readonly id: string;
    readonly label: string;
    readonly remaining: number;
    readonly resetsIn: string | null;
  }>;
}

function summarizePool(
  pool: LimitPool,
  now: number,
  messages: ReturnType<typeof useMessages>,
  options?: {
    readonly key?: string;
    readonly label?: string;
    readonly badgeName?: string | undefined;
  },
): HeaderQuotaSummary | null {
  const windows = displayLimitWindows(pool);
  if (windows.length === 0) return null;
  const formatted = windows.map((window: LimitPoolWindow) => ({
    id: `${window.kind}:${window.id}`,
    label: window.label,
    remaining: remainingPercent(window),
    resetsIn: formatResetsIn(window, now, messages, "refill"),
  }));
  const tightest = formatted.reduce((lowest, item) =>
    item.remaining < lowest.remaining ? item : lowest,
  );
  const label =
    options?.label ?? providerClients.get(pool.driver)?.label ?? String(pool.driver);
  return {
    key: options?.key ?? `pool:${pool.driver}`,
    label,
    badgeName: options?.badgeName,
    driver: pool.driver,
    accentColor: pool.accounts[0]?.accentColor,
    remaining: tightest.remaining,
    resetsIn: tightest.resetsIn,
    windowLabel: tightest.label,
    windows: formatted.map((item) => ({
      ...item,
      resetsIn: item.resetsIn ? item.resetsIn.replace(/^↻\s*/, "") : null,
    })),
  };
}

function summarizeAntigravityAccount(
  account: LimitAccount,
  now: number,
  messages: ReturnType<typeof useMessages>,
): HeaderQuotaSummary | null {
  const [pool] = collectLimitPools([account], now);
  if (!pool) return null;
  const accountName = account.displayName ?? account.email ?? undefined;
  const baseLabel = providerClients.get(account.driver)?.label ?? String(account.driver);
  return summarizePool(pool, now, messages, {
    key: `account:${account.key}`,
    label: accountName ? `${baseLabel} · ${accountName}` : baseLabel,
    badgeName: account.displayName ?? undefined,
  });
}

function QuotaProviderGlyph({
  driver,
  label,
  badgeName,
  accentColor,
  className,
  iconClassName,
}: {
  readonly driver: LimitPool["driver"] | null;
  readonly label: string;
  readonly badgeName?: string | undefined;
  readonly accentColor?: string | undefined;
  readonly className: string;
  readonly iconClassName: string;
}) {
  if (driver === null) {
    return <GaugeIcon aria-hidden className={iconClassName} />;
  }
  return (
    <ProviderInstanceIcon
      driverKind={driver}
      displayName={badgeName ?? label}
      accentColor={accentColor}
      showBadge={Boolean(badgeName)}
      className={className}
      iconClassName={iconClassName}
    />
  );
}

export const HeaderUsageLimits = memo(function HeaderUsageLimits() {
  const gt = useGT();
  const messages = useMessages();
  const navigate = useNavigate();
  const [open, setOpen] = useState(false);
  const [refreshing, setRefreshing] = useState(false);
  const nowIso = useNowMinute();
  const now = Date.parse(nowIso);
  const presentations = useAtomValue(environmentPresentations.presentationsWithProvidersAtom);
  const refreshProviders = useAtomCommand(serverEnvironment.refreshProviders, {
    reportFailure: false,
  });

  const items: HeaderQuotaSummary[] = [];
  const allAccounts = collectLimitAccounts(presentations);
  const antigravityAccounts = allAccounts.filter((account) => account.driver === "antigravity");
  const pooledAccounts = allAccounts.filter((account) => account.driver !== "antigravity");

  for (const pool of collectLimitPools(pooledAccounts, now)) {
    const summary = summarizePool(pool, now, messages);
    if (summary) items.push(summary);
  }
  for (const account of antigravityAccounts) {
    const summary = summarizeAntigravityAccount(account, now, messages);
    if (summary) items.push(summary);
  }
  const quotaSources = collectHttpQuotaSources(presentations);
  for (const source of quotaSources) {
    const windows = (source.quotaAccounts ?? []).flatMap((account) =>
      account.windows.map((window) => ({
        id: `${account.id}:${window.id}`,
        label: `${account.label} · ${window.label}`,
        remaining: remainingPercent(window),
        resetsIn: formatResetsIn(window, now, messages, "in"),
      })),
    );
    if (windows.length === 0) continue;
    const tightest = windows.reduce((lowest, item) =>
      item.remaining < lowest.remaining ? item : lowest,
    );
    items.push({
      key: `source:${source.key}`,
      label: source.label,
      driver: source.accounts[0]?.driver ?? null,
      remaining: tightest.remaining,
      resetsIn: tightest.resetsIn ? tightest.resetsIn.replace(/^in\s+/, "↻ ") : null,
      windowLabel: tightest.label,
      windows,
    });
  }

  if (items.length === 0) return null;

  const handleRefresh = () => {
    if (refreshing) return;
    setRefreshing(true);
    void Promise.all(
      Array.from(presentations, ([environmentId, presentation]) => {
        if (presentation.connection.phase === "connected" && presentation.serverConfig !== null) {
          return refreshUsageLimits(
            environmentId,
            () => refreshProviders({ environmentId, input: { limitsOnly: true } }),
            false,
          );
        }
        return undefined;
      }),
    ).finally(() => {
      setRefreshing(false);
    });
  };

  const visibleItems = items.slice(0, 5);
  const overflowCount = Math.max(0, items.length - visibleItems.length);

  return (
    <Popover open={open} onOpenChange={setOpen}>
      <PopoverTrigger
        render={
          <button
            type="button"
            aria-label={gt`Usage limits`}
            data-testid="header-usage-limits-trigger"
            className="[-webkit-app-region:no-drag] inline-flex h-7 shrink-0 cursor-pointer items-center gap-1.5 rounded-full border border-border/55 bg-background/90 px-2 text-xs text-foreground/90 transition-colors hover:bg-accent/70 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
          />
        }
      >
        <GaugeIcon aria-hidden className="size-3.5 shrink-0 text-muted-foreground md:hidden" />
        <span className="hidden items-center gap-2 md:inline-flex">
          {visibleItems.map((item) => {
            const color =
              normalizeProviderAccentColor(item.accentColor) ??
              (item.driver ? barColor(item.driver) : "var(--primary)");
            return (
              <span key={item.key} className="inline-flex items-center gap-1.5">
                <QuotaProviderGlyph
                  driver={item.driver}
                  label={item.label}
                  badgeName={item.badgeName}
                  accentColor={item.accentColor}
                  className="size-3.5"
                  iconClassName="size-3 text-foreground/80"
                />
                <span className="flex flex-col leading-none">
                  <span className="flex items-center gap-1 text-2xs font-medium tabular-nums">
                    <span>{item.remaining}%</span>
                    {item.resetsIn ? (
                      <span className="text-3xs font-normal text-muted-foreground">
                        {item.resetsIn}
                      </span>
                    ) : null}
                  </span>
                  <span className="mt-0.5 h-0.5 w-8 overflow-hidden rounded-full bg-muted">
                    <span
                      className="block h-full rounded-full"
                      style={{
                        width: `${Math.max(0, Math.min(100, item.remaining))}%`,
                        backgroundColor: color,
                      }}
                    />
                  </span>
                </span>
              </span>
            );
          })}
          {overflowCount > 0 ? (
            <span className="rounded-full bg-muted px-1.5 py-0.5 text-3xs leading-none font-medium tabular-nums text-muted-foreground">
              +{overflowCount}
            </span>
          ) : null}
        </span>
        <span className="text-2xs font-medium tabular-nums md:hidden">
          {visibleItems[0]?.remaining}%
        </span>
      </PopoverTrigger>
      <PopoverPopup align="end" side="bottom" sideOffset={8} className="w-80">
        <div className="mb-2.5 flex items-center justify-between gap-2">
          <span className="text-xs font-semibold tracking-tight text-foreground">
            {gt`Subscription limits`}
          </span>
          <div className="flex items-center gap-1">
            <Button
              size="icon-xs"
              variant="ghost-muted"
              aria-label={gt`Refresh usage limits`}
              onClick={handleRefresh}
            >
              <RefreshIcon refreshing={refreshing} className="size-3.5" />
            </Button>
            <Button
              size="xs"
              variant="ghost-muted"
              onClick={() => {
                setOpen(false);
                void navigate({ to: "/usage" });
              }}
            >
              <span>{gt`Details`}</span>
              <ExternalLinkIcon aria-hidden className="size-3" />
            </Button>
          </div>
        </div>
        <div className="space-y-3">
          {items.map((item) => {
            const color =
              normalizeProviderAccentColor(item.accentColor) ??
              (item.driver ? barColor(item.driver) : "var(--primary)");
            return (
              <div key={item.key} className="space-y-1.5">
                <div className="flex items-center gap-1.5 text-xs font-medium text-foreground">
                  <QuotaProviderGlyph
                    driver={item.driver}
                    label={item.label}
                    badgeName={item.badgeName}
                    accentColor={item.accentColor}
                    className="size-4"
                    iconClassName="size-3.5 text-foreground/80"
                  />
                  <span className="truncate">{item.label}</span>
                </div>
                <div className="space-y-1 pl-5">
                  {item.windows.map((window) => (
                    <div key={window.id} className="space-y-0.5">
                      <div className="flex items-baseline justify-between gap-2 text-2xs">
                        <span className="truncate text-muted-foreground">{window.label}</span>
                        <span className="shrink-0 tabular-nums text-foreground">
                          <span className="font-semibold">{window.remaining}%</span>
                          {window.resetsIn ? (
                            <span className="text-muted-foreground"> · {window.resetsIn}</span>
                          ) : null}
                        </span>
                      </div>
                      <div className="h-1.5 w-full overflow-hidden rounded-full bg-muted">
                        <div
                          className={cn("h-full rounded-full")}
                          style={{
                            width: `${Math.max(0, Math.min(100, window.remaining))}%`,
                            backgroundColor: color,
                          }}
                        />
                      </div>
                    </div>
                  ))}
                </div>
              </div>
            );
          })}
        </div>
      </PopoverPopup>
    </Popover>
  );
});
