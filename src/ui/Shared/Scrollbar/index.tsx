import classNames from "classnames";
import {
  OverlayScrollbarsComponent,
  type OverlayScrollbarsComponentProps,
  type OverlayScrollbarsComponentRef,
} from "overlayscrollbars-react";
import {
  forwardRef,
  useImperativeHandle,
  useLayoutEffect,
  useMemo,
  useRef,
  useSyncExternalStore,
} from "react";

import styles from "./index.module.scss";
import {
  createNativeOverlayInstance,
  mapOverflowBehavior,
} from "./nativeAdapter";
import { NativeScrollRail } from "./NativeScrollRail";

const COARSE_POINTER_QUERY = "(any-pointer: coarse)";
const FINE_POINTER_QUERY = "(pointer: fine)";

function safeMatchMedia(query: string): MediaQueryList | undefined {
  if (
    typeof window === "undefined" ||
    typeof window.matchMedia !== "function"
  ) {
    return undefined;
  }
  try {
    return window.matchMedia(query);
  } catch {
    return undefined;
  }
}

function subscribeTouchOnlyPointer(listener: () => void): () => void {
  const coarseMedia = safeMatchMedia(COARSE_POINTER_QUERY);
  const fineMedia = safeMatchMedia(FINE_POINTER_QUERY);
  coarseMedia?.addEventListener?.("change", listener);
  fineMedia?.addEventListener?.("change", listener);
  return () => {
    coarseMedia?.removeEventListener?.("change", listener);
    fineMedia?.removeEventListener?.("change", listener);
  };
}

/** 仅当存在粗指针且主指针不是 fine 时，才视为纯触屏移动设备启用原生惯性滚动。 */
function getTouchOnlyPointerSnapshot(): boolean {
  const coarsePointer = safeMatchMedia(COARSE_POINTER_QUERY)?.matches ?? false;
  const finePointer = safeMatchMedia(FINE_POINTER_QUERY)?.matches ?? false;
  return coarsePointer && !finePointer;
}

const subscribeNever = () => () => undefined;
const getDefaultPointerSnapshot = () => false;

/** 未指定模式时，纯触屏设备使用原生滚动，其余设备使用 OverlayScrollbars。 */
export const ScrollableArea = forwardRef<
  OverlayScrollbarsComponentRef<"div">,
  React.PropsWithChildren<{
    scrollProps?: OverlayScrollbarsComponentProps;
    elementProps?: React.HTMLAttributes<HTMLElement>;
    className?: string;
    style?: React.CSSProperties;
    mode?: "native" | "overlay";
    nativeRail?: "x" | "y";
    maxHeight?: string; // 如果不指定，默认"100%"
    "data-testid"?: string;
  }>
>(
  (
    {
      scrollProps = {},
      elementProps,
      className,
      style,
      children,
      maxHeight,
      mode,
      nativeRail,
      "data-testid": testId,
    },
    ref,
  ) => {
    const isTouchOnlyPointer = useSyncExternalStore(
      mode ? subscribeNever : subscribeTouchOnlyPointer,
      mode ? getDefaultPointerSnapshot : getTouchOnlyPointerSnapshot,
      getDefaultPointerSnapshot,
    );
    const native = mode ? mode === "native" : isTouchOnlyPointer;
    const osRef = useRef<OverlayScrollbarsComponentRef<"div">>(null);
    const nativeHostRef = useRef<HTMLDivElement>(null);
    const nativeViewportRef = useRef<HTMLDivElement>(null);
    const nativeContentRef = useRef<HTMLDivElement>(null);
    const nativeInstance = useRef<ReturnType<
      typeof createNativeOverlayInstance
    > | null>(null);

    useImperativeHandle(
      ref,
      () => ({
        getElement: () =>
          native
            ? nativeHostRef.current ?? nativeViewportRef.current
            : osRef.current?.getElement() ?? null,
        osInstance: () =>
          native ? nativeInstance.current : osRef.current?.osInstance() ?? null,
      }),
      [native],
    );

    const { options, ...rest } = scrollProps;
    const overlayOptions = useMemo<OverlayScrollbarsComponentProps["options"]>(
      () => ({
        scrollbars: { autoHide: "scroll", theme: "os-theme-light" },
        overflow: { x: "hidden", y: "scroll" },
        ...(options && typeof options === "object" ? options : {}),
      }),
      [options],
    );
    const initializedEventRef = useRef<
      | ((instance: ReturnType<typeof createNativeOverlayInstance>) => void)
      | undefined
    >(undefined);
    initializedEventRef.current =
      rest.events && typeof rest.events === "object"
        ? (
            rest.events as {
              initialized?: (
                instance: ReturnType<typeof createNativeOverlayInstance>,
              ) => void;
            }
          ).initialized
        : undefined;

    useLayoutEffect(() => {
      if (!native || !nativeViewportRef.current) return;
      const instance = createNativeOverlayInstance(
        nativeViewportRef.current,
        nativeContentRef.current,
      );
      nativeInstance.current = instance;
      initializedEventRef.current?.(instance);
      return () => {
        nativeInstance.current = null;
      };
    }, [native]);

    if (native) {
      const {
        element: _element,
        events: _events,
        defer: _defer,
        className: scrollClassName,
        style: scrollStyle,
        ...nativeDivProps
      } = rest;
      const resolvedOptions =
        options && typeof options === "object" ? options : undefined;
      const overflowX = mapOverflowBehavior(
        resolvedOptions?.overflow?.x ?? "hidden",
      );
      const overflowY = mapOverflowBehavior(
        resolvedOptions?.overflow?.y ?? "scroll",
      );

      return (
        <div
          ref={nativeHostRef}
          data-testid={testId}
          data-overlayscrollbars="native"
          className={scrollClassName}
          data-native-rail={nativeRail}
          style={{
            display: "flex",
            flexDirection: "row",
            alignItems: "stretch",
            height: "100%",
            maxHeight: maxHeight ?? "100%",
            minHeight: 0,
            ...scrollStyle,
          }}
          {...nativeDivProps}
        >
          <div
            ref={nativeViewportRef}
            data-overlayscrollbars-viewport="native"
            data-native-overflow-x={overflowX}
            data-native-overflow-y={overflowY}
            className={classNames(styles.native)}
            style={{
              flex: "auto",
              width: "100%",
              minWidth: 0,
              minHeight: 0,
            }}
          >
            <div
              ref={nativeContentRef}
              className={className}
              style={style}
              {...elementProps}
            >
              {children}
            </div>
          </div>
          {nativeRail && (
            <NativeScrollRail
              axis={nativeRail}
              viewportRef={nativeViewportRef}
              contentRef={nativeContentRef}
            />
          )}
        </div>
      );
    }

    return (
      <OverlayScrollbarsComponent
        data-testid={testId}
        options={overlayOptions}
        defer
        style={{
          height: "100%",
          maxHeight: maxHeight ?? "100%",
        }}
        {...rest}
        ref={osRef}
      >
        <div className={className} style={style} {...elementProps}>
          {children}
        </div>
      </OverlayScrollbarsComponent>
    );
  },
);
