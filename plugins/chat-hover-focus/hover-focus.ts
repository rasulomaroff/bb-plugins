const PANE = "[data-split-pane-id]";
const SIDE_CHAT = "[data-bb-plugin-root][data-bb-plugin='side-chat']";
const REGION = `${SIDE_CHAT}, ${PANE}`;
const THREAD = "[data-thread-window]";
const MAIN_COMPOSER = "[data-app-composer-role='primary'] [data-composer-box]";
const SIDE_COMPOSER = "[data-app-composer-role='secondary'] [data-composer-box]";
const EDITOR = "[contenteditable='true'][role='textbox'], textarea, input[type='text']";
const BLOCKED = "[hidden], [inert], [aria-hidden='true'], [aria-disabled='true'], [aria-readonly='true']";
const FOCUS_GUARD = [
  "input", "textarea", "select", "iframe", "[contenteditable]:not([contenteditable='false'])",
  "[role='textbox']", "[role='searchbox']", "[role='combobox']", "[role='spinbutton']",
  "[role='slider']", "[role='checkbox']", "[role='radio']", "[role='switch']",
  "[role='dialog']", "[role='alertdialog']", "[role='menu']",
].join(", ");
const KEYBOARD_GUARD = `${FOCUS_GUARD}, button, a[href], summary, [role='button'], [role='link'], [role='tab'], [role='listbox'], [role='menuitem'], [role='tree'], [role='grid']`;

function visible(element: HTMLElement): boolean {
  return !element.closest(BLOCKED)
    && (element.checkVisibility?.({ checkVisibilityCSS: true })
      ?? (element.getClientRects().length > 0 && getComputedStyle(element).visibility === "visible"));
}

function threadEditor(pane: Element): HTMLElement | undefined {
  // BB renders docked Side Chat's thread composer with the secondary role.
  // Restrict that role to the Side Chat mount, never inline or other editors.
  const selector = pane.matches(SIDE_CHAT) ? SIDE_COMPOSER : MAIN_COMPOSER;
  const editors = Array.from(pane.querySelectorAll<HTMLElement>(selector))
    .filter((box) => box.closest(REGION) === pane && box.closest(THREAD))
    .flatMap((box) => Array.from(box.querySelectorAll<HTMLElement>(EDITOR)))
    .filter((editor) => !editor.matches(":disabled, [readonly]") && visible(editor));
  return editors.length === 1 ? editors[0] : undefined;
}

function threadSurface(editor: HTMLElement): Element | null {
  // BB keys the scroll viewport (or the document-style thread window) by
  // thread. A split pane itself can be reused to show another conversation.
  return editor.closest("[data-page-scroll-viewport]") ?? editor.closest(THREAD);
}

function preservesFocus(element: Element | null, selector: string): boolean {
  return !!element?.closest(selector) || (element instanceof HTMLElement && element.isContentEditable);
}

export function mountHoverFocus(doc: Document, activatePane: (paneId: string) => void): () => void {
  const view = doc.defaultView;
  if (!view) return () => {};

  let resume: { editor: HTMLElement; pane: Element; surface: Element; caret?: Range } | undefined;
  let pointer: { x: number; y: number } | undefined;
  let pendingPane: Element | undefined;
  let frame: number | undefined;
  const observer = new MutationObserver(() => scheduleRetry());

  function cancelHover() {
    pendingPane = undefined;
    observer.disconnect();
    if (frame !== undefined) view!.cancelAnimationFrame(frame);
    frame = undefined;
  }

  const hoveredPane = () => pointer && doc.elementFromPoint(pointer.x, pointer.y)?.closest(REGION);

  function tryHover() {
    const pane = pendingPane;
    if (!pane) return;
    if (!pane.isConnected || hoveredPane() !== pane) return cancelHover();
    if (!doc.hasFocus()) return;

    const editor = threadEditor(pane);
    if (!editor) return;
    const active = doc.activeElement;
    if (active !== editor && preservesFocus(active, FOCUS_GUARD)) {
      // A focused thread composer may hand off to another pane. A GenUI
      // field or inline editor is not a thread composer and keeps focus.
      const activePane = active?.closest(REGION);
      if (!activePane || activePane === pane || threadEditor(activePane) !== active) return;
    }
    const paneId = pane.getAttribute("data-split-pane-id");
    if (paneId) activatePane(paneId);
    if (active !== editor) editor.focus({ preventScroll: true });
    if (doc.activeElement === editor) cancelHover();
  }

  function scheduleRetry() {
    if (!pendingPane || frame !== undefined) return;
    frame = view!.requestAnimationFrame(() => {
      frame = undefined;
      tryHover();
    });
  }

  const rememberPointer = (event: PointerEvent) => {
    if (event.pointerType === "mouse") pointer = { x: event.clientX, y: event.clientY };
  };
  const onPointerMove = (event: PointerEvent) => {
    rememberPointer(event);
    if (event.pointerType === "mouse" && event.buttons === 0) scheduleRetry();
  };
  const onPointerOut = (event: PointerEvent) => {
    if (event.pointerType !== "mouse") return;
    if (!event.relatedTarget) pointer = undefined;
    if (pendingPane && !(event.relatedTarget instanceof Element &&
        event.relatedTarget.closest(REGION) === pendingPane)) cancelHover();
  };

  const onPointerOver = (event: PointerEvent) => {
    rememberPointer(event);
    if (event.pointerType !== "mouse" || event.buttons !== 0 || !(event.target instanceof Element)) return;
    // Treat the header, timeline, and footer as a single hover region.
    const pane = event.target.closest(REGION);
    if (!pane || (event.relatedTarget instanceof Element && event.relatedTarget.closest(REGION) === pane)) return;

    cancelHover();
    pendingPane = pane;
    observer.observe(pane, { childList: true, subtree: true, attributes: true });
    tryHover();
  };

  const onPointerDown = (event: PointerEvent) => {
    rememberPointer(event);
    // A click takes precedence over an unfinished hover attempt.
    cancelHover();
    if (event.button !== 0 || !(event.target instanceof Element)) return;
    const active = doc.activeElement;
    const pane = active?.closest(REGION);
    const clickedPane = event.target.closest(REGION);
    const editor = pane ? threadEditor(pane) : undefined;
    const surface = editor && threadSurface(editor);
    if (editor && pane && surface && active === editor && !editor.contains(event.target) &&
        clickedPane === pane) {
      // Capture before the browser moves focus as part of the click.
      const selection = doc.getSelection();
      const range = selection?.rangeCount ? selection.getRangeAt(0) : undefined;
      const caret = range && editor.contains(range.commonAncestorContainer) ? range.cloneRange() : undefined;
      resume = { editor, pane, surface, caret };
    } else if (active === editor || (clickedPane && clickedPane !== resume?.pane)) {
      resume = undefined;
    }
  };

  function resumeEditor(event: Event): HTMLElement | undefined {
    if (!resume || event.defaultPrevented || !event.cancelable || !doc.hasFocus()) return;

    const { editor: original, pane, surface, caret } = resume;
    if (!surface.isConnected || !pane.contains(surface)) {
      resume = undefined;
      return;
    }
    if (hoveredPane() !== pane) return;
    const editor = threadEditor(pane);
    if (!editor) return;
    if (threadSurface(editor) !== surface || (editor !== original && original.isConnected) ||
        doc.activeElement === editor) {
      resume = undefined;
      return;
    }
    if (preservesFocus(doc.activeElement, KEYBOARD_GUARD) || preservesFocus(
      event.target instanceof Element ? event.target : null, KEYBOARD_GUARD,
    )) return;

    resume = undefined;
    editor.focus({ preventScroll: true });
    if (doc.activeElement !== editor) return;
    if (editor === original && caret && editor.contains(caret.commonAncestorContainer)) {
      const selection = doc.getSelection();
      selection?.removeAllRanges();
      selection?.addRange(caret);
    } else if (editor !== original) {
      // The old range belongs to discarded DOM. Append rather than replacing
      // any text in the rebuilt draft or guessing an offset in new markup.
      if (editor.isContentEditable) doc.getSelection()?.collapse(editor, editor.childNodes.length);
      else if (editor instanceof HTMLInputElement || editor instanceof HTMLTextAreaElement) {
        editor.setSelectionRange(editor.value.length, editor.value.length);
      }
    }
    return editor;
  }

  const onKeyDown = (event: KeyboardEvent) => {
    if (event.isComposing || event.metaKey || event.ctrlKey || event.altKey || !/^[^\p{C}]$/u.test(event.key)) return;
    // Let the editor receive a normal input event and manage undo.
    if (resumeEditor(event) && doc.execCommand("insertText", false, event.key)) event.preventDefault();
  };

  const onPaste = (event: ClipboardEvent) => {
    const data = event.clipboardData;
    if (!event.isTrusted || !data?.types.length) return;
    const editor = resumeEditor(event);
    if (!editor) return;

    // The real paste is already targeted elsewhere. Give BB's composer the
    // original data (including HTML/files) so its own paste handlers run.
    const forwarded = new ClipboardEvent("paste", {
      bubbles: true, cancelable: true, composed: true, clipboardData: data,
    });
    if (!editor.dispatchEvent(forwarded)) {
      event.preventDefault();
      return;
    }
    // Synthetic paste has no native insertion fallback. For a plain editor,
    // insert text ourselves only if its paste handler did not consume it.
    const text = data.getData("text/plain");
    if (text && doc.activeElement === editor && doc.execCommand("insertText", false, text)) event.preventDefault();
  };

  const passive = { passive: true };
  doc.addEventListener("pointerover", onPointerOver, passive);
  doc.addEventListener("pointermove", onPointerMove, passive);
  doc.addEventListener("pointerout", onPointerOut, passive);
  doc.addEventListener("pointerdown", onPointerDown, { ...passive, capture: true });
  doc.addEventListener("keydown", onKeyDown);
  doc.addEventListener("paste", onPaste);
  doc.addEventListener("focusout", scheduleRetry);
  view.addEventListener("focus", scheduleRetry);
  return () => {
    cancelHover();
    doc.removeEventListener("focusout", scheduleRetry);
    view.removeEventListener("focus", scheduleRetry);
    doc.removeEventListener("pointerover", onPointerOver);
    doc.removeEventListener("pointermove", onPointerMove);
    doc.removeEventListener("pointerout", onPointerOut);
    doc.removeEventListener("pointerdown", onPointerDown, true);
    doc.removeEventListener("keydown", onKeyDown);
    doc.removeEventListener("paste", onPaste);
  };
}
