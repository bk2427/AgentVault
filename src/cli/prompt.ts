import readline from "node:readline";

/** Prompt for a line of input. */
export function ask(question: string): Promise<string> {
  const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
  return new Promise((resolve) => {
    rl.question(question, (answer) => {
      rl.close();
      resolve(answer.trim());
    });
  });
}

/**
 * Prompt for a secret. On an interactive TTY the typed characters are masked.
 * When stdin is piped (scripts/tests) there is nothing to mask, so we just read
 * the line — this also avoids the fragile readline-in-terminal-mode-over-a-pipe
 * behavior.
 */
export function askSecret(question: string): Promise<string> {
  if (!process.stdin.isTTY) return ask(question);

  const rl = readline.createInterface({ input: process.stdin, output: process.stdout, terminal: true });
  let prompted = false;
  (rl as unknown as { _writeToOutput: (s: string) => void })._writeToOutput = (s: string) => {
    if (!prompted) {
      process.stdout.write(s); // emit the question once
      prompted = true;
    } else if (s.includes("\n") || s.includes("\r")) {
      process.stdout.write("\n");
    }
    // otherwise swallow to mask the secret
  };
  return new Promise((resolve) => {
    rl.question(question, (answer) => {
      rl.close();
      resolve(answer.trim());
    });
  });
}
