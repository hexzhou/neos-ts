import classNames from "classnames";
import {
  OverlayScrollbarsComponent,
  type OverlayScrollbarsComponentProps,
  type OverlayScrollbarsComponentRef,
} from "overlayscrollbars-react";
import {
  forwardRef,
  useImperativeHandle,
  useRef,
  useSyncExternalStore,
} from "react";

import styles from "./index.module.scss";
import {
  createNativeOverlayInstance,
  mapOverflowBehavior,
} from "./nativeAdapter";

const COARSE_POINTER_QUERY = "(any-pointer: coarse)";

function getCoarsePointerMedia(): MediaQueryList | undefined {
  if (
    typeof window === "undefined" ||
    typeof window.matchMedia !== "function"
  ) {
    return undefined;
  }
  return window.matchMedia(COARSE_POINTER_QUERY);
}

function subscribeCoarsePointer(listener: () => void): () => void {
  const media = getCoarsePointerMedia();
  if (!media) return () => undefined;
  media.addEventListener("change", listener);
  return () => media.removeEventListener("change", listener);
}

function getCoarsePointerSnapshot(): boolean {
  return getCoarsePointerMedia()?.matches ?? false;
}

/**
 * @desc 创建漂亮的滚动条，包裹一些可能溢出的元素。
 * @why chrome在113之后，取消了overflow: overlay的支持，所以桌面端使用overlayScrollbars来实现；
 *      触屏设备检测 (any-pointer: coarse) 后直接走轻量原生惯性滚动并保持 ref API 完全等价。
 */
export const ScrollableArea = forwardRef<
  OverlayScrollbarsComponentRef<"div">,
  React.PropsWithChildren<{
    scrollProps?: OverlayScrollbarsComponentProps;
    elementProps?: React.HTMLAttributes<HTMLElement>;
    className?: string;
    style?: React.CSSProperties;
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
      "data-testid": testId,
    },
    ref,
  ) => {
    const isCoarsePointer = useSyncExternalStore(
      subscribeCoarsePointer,
      getCoarsePointerSnapshot,
      () => false,
    );
    const osRef = useRef<OverlayScrollbarsComponentRef<"div">>(null);
    const nativeViewportRef = useRef<HTMLDivElement>(null);
    const nativeContentRef = useRef<HTMLDivElement>(null);

    useImperativeHandle(
      ref,
      () => ({
        getElement: () =>
          isCoarsePointer
            ? nativeViewportRef.current
            : osRef.current?.getElement() ?? null,
        osInstance: () => {
          if (!isCoarsePointer) {
            return osRef.current?.osInstance() ?? null;
          }
          const viewport = nativeViewportRef.current;
          return viewport
            ? createNativeOverlayInstance(viewport, nativeContentRef.current)
            : null;
        },
      }),
      [isCoarsePointer],
    );

    const { options = {}, ...rest } = scrollProps;

    if (isCoarsePointer) {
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
          ref={nativeViewportRef}
          data-testid={testId}
          data-overlayscrollbars="native"
          data-overlayscrollbars-viewport="native"
          className={classNames(styles.native, scrollClassName)}
          style={{
            height: "100%",
            maxHeight: maxHeight ?? "100%",
            overflowX,
            overflowY,
            ...scrollStyle,
          }}
          {...nativeDivProps}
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
      );
    }

    return (
      <OverlayScrollbarsComponent
        data-testid={testId}
        options={{
          scrollbars: {
            autoHide: "scroll",
            theme: "os-theme-light",
          },
          overflow: {
            x: "hidden",
            y: "scroll",
          },
          ...(options && typeof options === "object" ? options : {}),
        }}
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
