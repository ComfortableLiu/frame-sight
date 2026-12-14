import {
  createContext,
  useCallback,
  useContext,
  useMemo,
  useRef,
  useState,
} from 'react';

export type RouteName =
  | 'home'
  | 'agent'
  | 'analysis'
  | 'settings'
  | 'commentary-step-1'
  | 'commentary-step-2'
  | 'commentary-step-3'
  | 'commentary-step-4'
  | 'commentary-step-5'
  | 'commentary-step-6'
  | 'commentary-step-7';

export interface RouteEntry {
  name: RouteName;
  from?: RouteName;
}

interface RouterCtx {
  route: RouteEntry;
  push: (name: RouteName) => void;
  replace: (name: RouteName) => void;
  back: () => void;
  canBack: boolean;
}

const RouterContext = createContext<RouterCtx | null>(null);

const DEFAULT_ROUTE: RouteName = 'home';

export function routeToStep(name: RouteName): number | null {
  const m = name.match(/^commentary-step-(\d)$/);
  return m ? parseInt(m[1], 10) : null;
}

export function stepToRoute(step: number): RouteName {
  return `commentary-step-${Math.min(7, Math.max(1, step))}` as RouteName;
}

export function RouterProvider({ children }: { children: React.ReactNode }): JSX.Element {
  const [route, setRoute] = useState<RouteEntry>({ name: DEFAULT_ROUTE });
  const stackRef = useRef<RouteEntry[]>([]);
  const routeRef = useRef<RouteEntry>(route);
  // 仅用于让 canBack 响应式
  const [stackSize, setStackSize] = useState(0);

  const push = useCallback((name: RouteName) => {
    const cur = routeRef.current;
    // 同路由重复 push 不压栈
    if (cur.name === name) return;
    stackRef.current.push(cur);
    const entry = { name, from: cur.name };
    routeRef.current = entry;
    setRoute(entry);
    setStackSize(stackRef.current.length);
  }, []);

  const replace = useCallback((name: RouteName) => {
    const cur = routeRef.current;
    const entry = { name, from: cur.name };
    routeRef.current = entry;
    setRoute(entry);
  }, []);

  const back = useCallback(() => {
    const prev = stackRef.current.pop();
    const cur = routeRef.current;
    const entry = { ...(prev ?? { name: DEFAULT_ROUTE }), from: cur.name };
    routeRef.current = entry;
    setRoute(entry);
    setStackSize(stackRef.current.length);
  }, []);

  const canBack = stackSize > 0;

  const value = useMemo<RouterCtx>(
    () => ({ route, push, replace, back, canBack }),
    [route, push, replace, back, canBack],
  );

  return (
    <RouterContext.Provider value={value}>
      {children}
    </RouterContext.Provider>
  );
}

export function useRouter(): RouterCtx {
  const ctx = useContext(RouterContext);
  if (!ctx) throw new Error('useRouter must be inside RouterProvider');
  return ctx;
}
