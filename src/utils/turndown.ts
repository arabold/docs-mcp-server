import type TurndownService from "turndown";

/**
 * Keeps the state of the checkboxes in loose task lists, where the checkbox sits
 * in a paragraph inside the list item. The GFM `taskListItems` plugin only
 * handles tight ones.
 *
 * @param turndownService The service to add the rule to.
 */
export function looseTaskListItems(turndownService: TurndownService): void {
  turndownService.addRule("looseTaskListItems", {
    filter: (node) =>
      node.nodeName === "INPUT" &&
      node.getAttribute("type") === "checkbox" &&
      node.parentNode?.nodeName === "P" &&
      node.parentNode.parentNode?.nodeName === "LI" &&
      node.parentNode.firstChild === node,
    replacement: (_content, node) =>
      (node as HTMLInputElement).checked ? "[x] " : "[ ] ",
  });
}
