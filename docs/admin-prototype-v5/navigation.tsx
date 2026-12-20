import { useLayoutEffect, useRef, useState } from "react";
import { Button, Dialog, DialogPanel, DialogTitle } from "@headlessui/react";
import { X } from "lucide-react";
const current = () => decodeURI(location.hash.slice(1)) || "0";
const positions = new Map<string, number>();
export const sheetParent = (path: string) => {
  const [root, b, part, key] = path.split("/");
  if (root === "library" && ["more", "delete"].includes(b)) return "0";
  if (root === "cast" && ["pick", "pickgroup"].includes(part)) return `cast/${b}/role/${key}`;
  if (root === "tasks" && b === "cancel") return `tasks/detail/${part}`;
  if (root === "0" && path.split("/").length === 5) return path.split("/").slice(0, 4).join("/");
  return "";
};
function parent(path: string) {
  const [root, book, view] = path.split("/");
  return (
    sheetParent(path) ||
    (root === "cast"
      ? view
        ? "cast/" + book
        : "0/" + book
      : root === "library"
        ? "0"
        : root === "0"
          ? view
            ? "0/" + book
            : "0"
          : root)
  );
}
function anchor(url: string) {
  return sheetParent(url) || url;
}
export function useNavigation() {
  const [url, setUrl] = useState(current);
  const previous = useRef(url);
  const [direction, setDirection] = useState("initial");
  const render = (target: string, back = false) => {
    const old = previous.current;
    if (!sheetParent(old)) positions.set(old, window.scrollY);
    previous.current = target;
    const from = old.split("/"),
      to = target.split("/");
    const sameChapter = from[0] === "0" && to[0] === "0" && !!from[2] && !!to[2];
    const d =
      anchor(old) === anchor(target) || sameChapter
        ? "still"
        : back
          ? "back"
          : to.length === 1
            ? "section"
            : "next";
    setDirection(d);
    setUrl(target);
  };
  useLayoutEffect(() => {
    try {
      history.scrollRestoration = "manual";
      if (!history.state?.demo) history.replaceState({ demo: true, idx: 0 }, "");
    } catch {
      /* Some file viewers block history writes. */
    }
    let index = history.state?.idx ?? 0;
    const pop = () => {
      const next = history.state?.idx ?? 0;
      render(current(), next <= index);
      index = next;
    };
    const mark = () => {
      index = history.state?.idx ?? 0;
    };
    window.addEventListener("popstate", pop);
    window.addEventListener("pbs-go", mark);
    return () => {
      window.removeEventListener("popstate", pop);
      window.removeEventListener("pbs-go", mark);
    };
  }, []);
  useLayoutEffect(() => {
    const restored = positions.get(anchor(url)) ?? 0;
    if (!sheetParent(url)) window.scrollTo(0, restored);
    if (!sheetParent(url) && direction !== "still")
      document.querySelector("main")?.focus({ preventScroll: true });
    if (
      direction === "initial" ||
      direction === "still" ||
      matchMedia("(prefers-reduced-motion: reduce)").matches
    )
      return;
    const panel = document.querySelector("main .stage");
    if (panel?.animate)
      panel.animate(
        [
          {
            opacity: 0.35,
            transform: `translate3d(${direction === "section" ? 0 : direction === "back" ? -14 : 22}px,${direction === "section" ? 6 : 0}px,0)`,
          },
          { opacity: 1, transform: "none" },
        ],
        { duration: direction === "section" ? 165 : 230, easing: "cubic-bezier(.2,.8,.2,1)" },
      );
  }, [url, direction]);
  const go = (raw: string) => {
    const path = raw.replace(/^#/, "");
    if (path === url) return;
    const state = history.state ?? {};
    const sameChapter =
      url.startsWith("0/") &&
      path.startsWith("0/") &&
      url.split("/").length >= 4 &&
      path.split("/").length >= 4;
    const close = sheetParent(url) && path === sheetParent(url);
    if (state.chapterOrigin === path && state.chapterDepth > 0) {
      history.go(-state.chapterDepth);
      return;
    }
    if (
      (close || parent(url) === path || !!sheetParent(url) || url.startsWith("cast/")) &&
      state.prev === path
    ) {
      history.back();
      return;
    }
    const replace =
      !!sheetParent(url) ||
      (sameChapter && !sheetParent(path)) ||
      (url.startsWith("voices") &&
        path.startsWith("voices") &&
        ["voices", "voices/groups"].includes(path) &&
        ["voices", "voices/groups"].includes(url));
    const next = replace ? { ...state } : { demo: true, idx: (state.idx ?? 0) + 1, prev: url };
    const source = state.chapterOrigin ?? url;
    if (/^0\/\d+\/\d+\/3$/.test(source) && path.startsWith("cast/" + source.split("/")[1] + "/")) {
      next.chapterOrigin = source;
      next.chapterDepth = (state.chapterDepth ?? 0) + (replace ? 0 : 1);
    }
    try {
      history[replace ? "replaceState" : "pushState"](next, "", "#" + path);
    } catch {
      location.hash = path;
    }
    window.dispatchEvent(new Event("pbs-go"));
    render(path, !!close || parent(url) === path);
  };
  const back = () => (history.state?.prev ? history.back() : go(parent(url)));
  return { url, go, back };
}
export function Grip({ close }: { close: () => void }) {
  const start = useRef(0);
  return (
    <div
      className="grip"
      aria-hidden="true"
      onPointerDown={(e) => {
        start.current = e.clientY;
        e.currentTarget.setPointerCapture(e.pointerId);
      }}
      onPointerUp={(e) => {
        if (e.clientY - start.current > 44) close();
      }}
    />
  );
}
export function Panel({
  title,
  close,
  children,
}: {
  title: string;
  close: () => void;
  children: React.ReactNode;
}) {
  return (
    <Dialog open onClose={close} className="overlay">
      <div className="shade" />
      <DialogPanel className="sheet nested">
        <Grip close={close} />
        <div className="panelbar">
          <DialogTitle className="sr-label">{title}</DialogTitle>
          <Button aria-label="关闭" onClick={close}>
            <X />
          </Button>
        </div>
        {children}
      </DialogPanel>
    </Dialog>
  );
}
