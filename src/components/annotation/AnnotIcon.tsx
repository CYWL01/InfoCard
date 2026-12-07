/**
 * 截图与贴图共用的标注工具图标。
 *
 * 两边标注工具此前各写一套 SVG（路径略有差异），现统一到这一份：
 * 以截图覆盖层的图标为准，并纳入贴图独有的 trash/grip 与截图独有的 pin/long/style。
 * 这样"标注工具"的图标表现完全一致，后续改图标只需改一处。
 */
export type AnnotIconName =
  | "select"
  | "pen"
  | "rect"
  | "ellipse"
  | "arrow"
  | "text"
  | "mosaic"
  | "watermark"
  | "ocr"
  | "translate"
  | "undo"
  | "redo"
  | "check"
  | "x"
  | "trash"
  | "grip"
  | "pin"
  | "long"
  | "full"
  | "style";

export default function AnnotIcon({
  name,
  size = 18,
}: {
  name: AnnotIconName;
  size?: number;
}) {
  return (
    <svg
      viewBox="0 0 24 24"
      width={size}
      height={size}
      fill="none"
      stroke="currentColor"
      strokeWidth="1.8"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
    >
      {name === "select" && <path d="M5 3l14 8-6 1.5L10 19z" />}
      {name === "pen" && (
        <>
          <path d="M4 20l4-1L18.5 8.5l-3-3L5 16z" />
          <path d="M14 6l3 3" />
        </>
      )}
      {name === "rect" && <rect x="4" y="5" width="16" height="14" rx="1.5" />}
      {name === "ellipse" && <circle cx="12" cy="12" r="8" />}
      {name === "arrow" && (
        <>
          <path d="M5 19L19 5" />
          <path d="M11 5h8v8" />
        </>
      )}
      {name === "text" && (
        <>
          <path d="M5 6V4h14v2" />
          <path d="M12 4v16" />
          <path d="M9 20h6" />
        </>
      )}
      {name === "mosaic" && (
        <>
          <rect x="4" y="4" width="7" height="7" />
          <rect x="13" y="4" width="7" height="7" />
          <rect x="4" y="13" width="7" height="7" />
          <rect x="13" y="13" width="7" height="7" />
        </>
      )}
      {name === "watermark" && (
        <>
          <path d="M12 3s6 6.2 6 10.2A6 6 0 0 1 6 13.2C6 9.2 12 3 12 3z" />
          <path d="M9.5 13.5a2.5 2.5 0 0 0 2.5 2.5" />
        </>
      )}
      {name === "ocr" && (
        <>
          <path d="M5 4h11l3 3v13H5z" />
          <path d="M8 10h8M8 13h8M8 16h5" />
        </>
      )}
      {name === "translate" && (
        <>
          <path d="M4 5h8M8 5v1.5c0 3-1.8 5.5-4 7" />
          <path d="M6.5 9.5c.9 2 2.6 3.6 4.5 4.5" />
          <path d="M13 20l4-10 4 10" />
          <path d="M14.4 17h5.2" />
        </>
      )}
      {name === "undo" && (
        <>
          <path d="M8 8L3 12l5 4" />
          <path d="M3 12h10a5 5 0 0 1 5 5v1" />
        </>
      )}
      {name === "redo" && (
        <>
          <path d="M16 8l5 4-5 4" />
          <path d="M21 12H11a5 5 0 0 0-5 5v1" />
        </>
      )}
      {name === "check" && <path d="M5 12.5l4.5 4.5L19 7.5" />}
      {name === "x" && <path d="M6 6l12 12M18 6L6 18" />}
      {name === "trash" && (
        <>
          <path d="M4 7h16M9 7V4h6v3M6 7l1 13h10l1-13" />
        </>
      )}
      {name === "grip" && (
        <>
          <circle cx="9" cy="7" r="1.1" fill="currentColor" stroke="none" />
          <circle cx="15" cy="7" r="1.1" fill="currentColor" stroke="none" />
          <circle cx="9" cy="12" r="1.1" fill="currentColor" stroke="none" />
          <circle cx="15" cy="12" r="1.1" fill="currentColor" stroke="none" />
          <circle cx="9" cy="17" r="1.1" fill="currentColor" stroke="none" />
          <circle cx="15" cy="17" r="1.1" fill="currentColor" stroke="none" />
        </>
      )}
      {name === "pin" && (
        <>
          <path d="M9 3h6l-1 6 4 3v2H6v-2l4-3z" />
          <path d="M12 14v7" />
        </>
      )}
      {name === "long" && (
        <>
          <rect x="6" y="3" width="12" height="18" rx="1.5" />
          <path d="M12 7v10" />
          <path d="M9 14l3 3 3-3" />
        </>
      )}
      {name === "full" && (
        <>
          <rect x="3" y="4.5" width="18" height="12.5" rx="1.5" />
          <path d="M8 20h8M12 17v3" />
        </>
      )}
      {name === "style" && (
        <>
          <path d="M12 3a9 9 0 1 0 0 18h1.2a2 2 0 0 0 1.6-3.2 2 2 0 0 1 1.6-3.2H19a3 3 0 0 0 3-3A8.6 8.6 0 0 0 12 3z" />
          <circle cx="7.5" cy="10.5" r="1" />
          <circle cx="11" cy="7" r="1" />
          <circle cx="15.5" cy="7.8" r="1" />
        </>
      )}
    </svg>
  );
}
