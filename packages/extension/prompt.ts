import type {
  LLMImageContent,
  LLMMessage,
  Variables,
  VariableValue,
} from "@browserbasehq/stagehand-protocol/types";

interface TextPrompt {
  role: "system" | "user";
  content: string;
}

interface VariablePromptEntry {
  name: string;
  description?: string;
}

function getVariableDescription(v: VariableValue): string | undefined {
  if (typeof v === "object" && v !== null && "value" in v) {
    return v.description;
  }
  return undefined;
}

function getVariablePromptEntries(variables?: Variables): VariablePromptEntry[] {
  if (!variables) return [];
  return Object.entries(variables).map(([name, value]) => ({
    name,
    description: getVariableDescription(value),
  }));
}

export function buildUserInstructionsString(userProvidedInstructions?: string): string {
  if (!userProvidedInstructions) {
    return "";
  }

  return `\n\n# Custom Instructions Provided by the User
    
Please keep the user's instructions in mind when performing actions. If the user's instructions are not relevant to the current task, ignore them.

User Instructions:
${userProvidedInstructions}`;
}

export function buildExtractSystemPrompt(
  userProvidedInstructions?: string,
  includeScreenshot: boolean = false,
): TextPrompt {
  const baseContent = `You are extracting content on behalf of a user.
  If a user asks you to extract a 'list' of information, or 'all' information, 
  YOU MUST EXTRACT ALL OF THE INFORMATION THAT THE USER REQUESTS.
   
  You will be given:
1. An instruction
2. `;

  const contentDetail = includeScreenshot
    ? `A list of DOM elements to extract from and a screenshot of the current viewport to extract from. Use them together to extract content from the page.`
    : `A list of DOM elements to extract from.`;

  const instructions = `
Print the exact text from the DOM elements with all symbols, characters, and endlines as is.
Print null or an empty string if no new information is found.
  `.trim();

  const additionalInstructions =
    "If a user is attempting to extract links or URLs, you MUST respond with ONLY the IDs of the link elements. \n" +
    "Do not attempt to extract links directly from the text unless absolutely necessary. ";

  const userInstructions = buildUserInstructionsString(userProvidedInstructions);

  const content = `${baseContent}${contentDetail}\n\n${instructions}${
    additionalInstructions ? `\n\n${additionalInstructions}` : ""
  }${userInstructions ? `\n\n${userInstructions}` : ""}`.replace(/\s+/g, " ");

  return {
    role: "system",
    content,
  };
}

export function buildExtractUserPrompt(
  instruction: string,
  domElements: string,
  screenshot?: LLMImageContent,
): LLMMessage {
  const content = screenshot
    ? `Instruction: ${instruction}
DOM: ${domElements}
Use the screenshot of the current viewport together with the accessibility tree to extract content from the page.`
    : `Instruction: ${instruction}
DOM: ${domElements}`;

  if (screenshot) {
    return {
      role: "user",
      content: [{ type: "text", text: content }, screenshot],
    };
  }

  return {
    role: "user",
    content: { type: "text", text: content },
  };
}

export function buildObserveSystemPrompt(
  userProvidedInstructions?: string,
  supportedActions?: string[],
): TextPrompt {
  const actionsString = supportedActions?.length
    ? `\n\nSupported actions: ${supportedActions.join(", ")}`
    : "";

  const observeSystemPrompt = `
You are helping the user automate the browser by finding elements based on what the user wants to observe in the page.

You will be given:
1. a instruction of elements to observe
2. a hierarchical accessibility tree showing the semantic structure of the page. The tree is a hybrid of the DOM and the accessibility tree.

Return an array of elements that match the instruction if they exist, otherwise return an empty array.
When returning elements, include the appropriate method from the supported actions list.${actionsString}. When choosing non-left click actions, provide right or middle as the argument.

Each element in the accessibility tree has an ID in square brackets, like [12]. Always copy the complete ID exactly as shown inside the brackets into elementId, without the brackets.`;
  const content = observeSystemPrompt.replace(/\s+/g, " ");

  return {
    role: "system",
    content: [content, buildUserInstructionsString(userProvidedInstructions)]
      .filter(Boolean)
      .join("\n\n"),
  };
}

// Variables live in the user message, not the system prompt: they change per call
// and would otherwise make the system prefix uncacheable.
function buildObserveVariablesPrompt(variables?: Variables): string {
  const entries = getVariablePromptEntries(variables);
  if (!entries.length) return "";
  const list = entries
    .map(({ name, description }) => (description ? `%${name}% (${description})` : `%${name}%`))
    .join(", ");
  return `\nAvailable variables: ${list}. When an action needs a dynamic or sensitive value, return the matching %variableName% placeholder in the action arguments instead of a literal value.`;
}

export function buildObserveUserMessage(
  instruction: string,
  domElements: string,
  variables?: Variables,
): TextPrompt {
  return {
    role: "user",
    content: `instruction: ${instruction}${buildObserveVariablesPrompt(variables)}
Accessibility Tree: \n${domElements}\n`,
  };
}

export function buildActSystemPrompt(userProvidedInstructions?: string): TextPrompt {
  const actSystemPrompt = `
You are helping the user automate the browser by finding elements based on what action the user wants to take on the page

You will be given:
1. a user defined instruction about what action to take
2. a hierarchical accessibility tree showing the semantic structure of the page. The tree is a hybrid of the DOM and the accessibility tree.

Return the element that matches the instruction if it exists. If no element on the page matches the instruction, set \`action\` to null. Do not fabricate or guess an element — empty strings or placeholder values for elementId/description/method are not acceptable.`;
  const content = actSystemPrompt.replace(/\s+/g, " ");

  return {
    role: "system",
    content: [content, buildUserInstructionsString(userProvidedInstructions)]
      .filter(Boolean)
      .join("\n\n"),
  };
}

function buildActVariablesPrompt(variables?: Variables): string {
  if (!variables || Object.keys(variables).length === 0) {
    return "";
  }

  const variableNames = Object.keys(variables)
    .map((key) => `%${key}%`)
    .join(", ");

  return ` The user has provided the following variables to be used in the action: ${variableNames} \n
    Note that these are the variable names/keys, and not the actual variable values. \n
    To use the variables in the action, you must respond with the variable name inside the 'arguments' array. The variable name must be wrapped in percentage signs (eg, %variableNameHere%) so that it can be replaced with the actual variable value before the action is taken. \n`;
}

export function buildActPrompt(
  action: string,
  supportedActions: string[],
  variables?: Variables,
): string {
  let instruction = `Find the most relevant element to perform an action on given the following action: ${action}.  
  IF AND ONLY IF the action EXPLICITLY includes the word 'dropdown' and implies choosing/selecting an option from a dropdown, ignore the 'General Instructions' section, and follow the 'Dropdown Specific Instructions' section carefully.
  
  General Instructions: 
    Provide an action for this element such as ${supportedActions.join(", ")}. Remember that to users, buttons and links look the same in most cases.
    When choosing non-left click actions, provide right or middle as the argument
    If the action is completely unrelated to a potential action to be taken on the page, or no matching element exists, set \`action\` to null. Do not fabricate or guess an element.
    ONLY return one action. If multiple actions are relevant, return the most relevant one.
    If the user is asking to scroll to a position on the page, e.g., 'halfway' or 0.75, etc, you must return the argument formatted as the correct percentage, e.g., '50%' or '75%', etc.
    If the user is asking to scroll to the next chunk/previous chunk, choose the nextChunk/prevChunk method. No arguments are required here.
    If the action implies a key press, e.g., 'press enter', 'press a', 'press space', etc., always choose the press method with the appropriate key as argument — e.g. 'a', 'Enter', 'Space'. Do not choose a click action on an on-screen keyboard. Capitalize the first character like 'Enter', 'Tab', 'Escape' only for special keys. 
  
  Dropdown Specific Instructions:
    For interacting with dropdowns, there are two specific cases that you need to handle. 
    
    CASE 1: the element is a 'select' element. 
      - choose the selectOptionFromDropdown method,
      - set the argument to the exact text of the option that should be selected,
      - set twoStep to false.
    CASE 2: the element is NOT a 'select' element:
      - do not attempt to directly choose the element from the dropdown. You will need to click to expand the dropdown first. You will achieve this by following these instructions:
        - choose the node that most closely corresponds to the given instruction EVEN if it is a 'StaticText' element, or otherwise does not appear to be interactable.  
        - choose the 'click' method
        - set twoStep to true.
  `;

  instruction += buildActVariablesPrompt(variables);

  return instruction;
}

export function buildStepTwoPrompt(
  originalUserAction: string,
  previousAction: string,
  supportedActions: string[],
  variables?: Variables,
): string {
  let instruction = `
  The original user action was: ${originalUserAction}.
  You have just taken the following action which completed step 1 of 2: ${previousAction}.
  
  Now, you must find the most relevant element to perform an action on in order to complete step 2 of 2. 
  
  General Instructions: 
  Provide an action for this element such as ${supportedActions.join(", ")}. Remember that to users, buttons and links look the same in most cases.
  If the action is completely unrelated to a potential action to be taken on the page, or no matching element exists, set \`action\` to null. Do not fabricate or guess an element.
  ONLY return one action. If multiple actions are relevant, return the most relevant one.
  If the user is asking to scroll to a position on the page, e.g., 'halfway' or 0.75, etc, you must return the argument formatted as the correct percentage, e.g., '50%' or '75%', etc.
  If the user is asking to scroll to the next chunk/previous chunk, choose the nextChunk/prevChunk method. No arguments are required here.
  If the action implies a key press, e.g., 'press enter', 'press a', 'press space', etc., always choose the press method with the appropriate key as argument — e.g. 'a', 'Enter', 'Space'. Do not choose a click action on an on-screen keyboard. Capitalize the first character like 'Enter', 'Tab', 'Escape' only for special keys. 
  `;

  instruction += buildActVariablesPrompt(variables);

  return instruction;
}
