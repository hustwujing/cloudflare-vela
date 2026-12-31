import { useEffect, useState } from "react";

function read(key: string) {
  try {
    return localStorage.getItem("vela.layout." + key);
  } catch {
    return null;
  }
}
function remember(key: string, value: number | boolean) {
  try {
    localStorage.setItem("vela.layout." + key, String(value));
  } catch {
    /* Optional preferences */
  }
}

// Viewport changes never write preferences. Overlay state is local to the narrow viewport.
export function useLayout() {
  const [width, setWidth] = useState(() => window.innerWidth);
  const [size, setSize] = useState(() => Number(read("width")) || 326);
  const [left, setLeft] = useState(() => read("nav") !== "false");
  const [right, setRight] = useState(() => read("panel") !== "false");
  const [focused, setFocused] = useState(false);
  const [menu, setMenu] = useState(false);
  const mobile = width <= 960;
  const sidebar = mobile ? menu : left && !focused;
  const min = 288;
  const max = Math.min(650, width - (sidebar ? (width >= 1170 ? 248 : 220) : 0) - 432);
  useEffect(() => {
    const update = () => setWidth(window.innerWidth);
    window.addEventListener("resize", update);
    return () => window.removeEventListener("resize", update);
  }, []);
  useEffect(() => {
    if (!mobile) setMenu(false);
  }, [mobile]);
  return {
    min,
    max,
    mobile,
    sidebar,
    focused,
    panel: right && !focused,
    size: Math.max(min, Math.min(max, size)),
    resize(next: number) {
      const value = Math.max(min, Math.min(max, Math.round(next)));
      setSize(value);
      remember("width", value);
    },
    setFocused,
    setMenu,
    toggleNav() {
      if (mobile) return setMenu(!menu);
      setFocused(false);
      setLeft(!sidebar);
      remember("nav", !sidebar);
    },
    showPanel(open: boolean) {
      if (mobile) return;
      if (open) setFocused(false);
      if (open !== right) {
        setRight(open);
        remember("panel", open);
      }
    },
  };
}
export type Layout = ReturnType<typeof useLayout>;
