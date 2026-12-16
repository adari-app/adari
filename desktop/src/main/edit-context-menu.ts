// Native macOS/desktop edit context menu for editable inputs (composer and text fields):
// spelling suggestions, Add to Dictionary, and standard Cut/Copy/Paste/Select All.
// Non-editable targets are left alone so React ContextMenu instances work untouched.

import { Menu, type ContextMenuParams, type MenuItemConstructorOptions, type WebContents } from "electron";

export function buildEditableContextMenu(
  params: Pick<ContextMenuParams, "isEditable" | "misspelledWord" | "dictionarySuggestions" | "editFlags">,
  actions: {
    replaceMisspelling(suggestion: string): void;
    addToDictionary(word: string): void;
  },
): MenuItemConstructorOptions[] | null {
  if (!params.isEditable) return null;
  const items: MenuItemConstructorOptions[] = [];

  if (params.misspelledWord !== "" && params.dictionarySuggestions.length > 0) {
    for (const suggestion of params.dictionarySuggestions.slice(0, 6)) {
      items.push({
        label: suggestion,
        click: () => actions.replaceMisspelling(suggestion),
      });
    }
    items.push({ type: "separator" });
  }

  if (params.misspelledWord !== "") {
    const word = params.misspelledWord;
    items.push({
      label: "Add to Dictionary",
      click: () => actions.addToDictionary(word),
    });
    items.push({ type: "separator" });
  }

  items.push(
    { role: "cut", enabled: params.editFlags.canCut },
    { role: "copy", enabled: params.editFlags.canCopy },
    { role: "paste", enabled: params.editFlags.canPaste },
    { type: "separator" },
    { role: "selectAll", enabled: params.editFlags.canSelectAll },
  );
  return items;
}

/** Attaches the native spell-check and edit context menu for editable elements on `contents`. */
export function attachEditableContextMenu(contents: WebContents): void {
  contents.on("context-menu", (_event, params) => {
    const template = buildEditableContextMenu(params, {
      replaceMisspelling: (suggestion) => contents.replaceMisspelling(suggestion),
      addToDictionary: (word) => contents.session.addWordToSpellCheckerDictionary(word),
    });
    if (template === null) return;
    Menu.buildFromTemplate(template).popup();
  });
}
