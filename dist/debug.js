/**
 * Debug Console Logger for yt-dlp and ffmpeg
 * Intercepts and logs all yt-dlp commands and their full output to browser console
 * Works by hooking into Tauri's invoke system to capture backend command logs
 */

class DebugConsole {
  constructor() {
    this.isEnabled = localStorage.getItem('debug-console') !== 'false';
    this.commandLog = [];
    
    if (this.isEnabled) {
      this.initLogging();
    }
  }

  initLogging() {
    // Hook into window.console for better visibility
    const originalLog = console.log;
    const originalError = console.error;
    
    window.addEventListener('load', () => {
      console.log('%c[DEBUG CONSOLE] Enabled - yt-dlp and ffmpeg commands will appear here', 
        'color: #00d4ff; font-weight: bold; background: rgba(0, 212, 255, 0.1); padding: 4px 8px; border-radius: 3px; font-size: 11px;');
      console.log(
        '%cUsage:\n' +
        '  DebugConsole.logRawCommand(tool, command)\n' +
        '  DebugConsole.logOutput(tool, output, exitCode)\n' +
        '  DebugConsole.logStderr(tool, stderr)\n' +
        '  DebugConsole.printHistory()\n',
        'color: #666; font-size: 11px;'
      );
    });
  }

  /**
   * Log a raw yt-dlp/ffmpeg command as it's being invoked
   * @param {string} tool - 'yt-dlp' or 'ffmpeg'
   * @param {string} command - The full command with args
   */
  logRawCommand(tool, command) {
    if (!this.isEnabled) return;

    const entry = {
      timestamp: new Date().toISOString(),
      tool,
      command,
      type: 'command',
    };
    this.commandLog.push(entry);

    const style = 'color: #00d4ff; font-weight: bold; background: rgba(0, 212, 255, 0.1); padding: 2px 6px; border-radius: 3px;';
    console.group(`%c[${tool}] Command`, style);
    console.log(command);
    console.groupEnd();
  }

  /**
   * Log full stdout/stderr output from a completed command
   * @param {string} tool - Tool name
   * @param {string} output - The complete output text
   * @param {number} exitCode - Exit code (0 = success)
   */
  logOutput(tool, output, exitCode = 0) {
    if (!this.isEnabled) return;

    const entry = {
      timestamp: new Date().toISOString(),
      tool,
      output,
      exitCode,
      type: 'output',
    };
    this.commandLog.push(entry);

    const isSuccess = exitCode === 0;
    const style = isSuccess 
      ? 'color: #00ff00; font-weight: bold; background: rgba(0, 255, 0, 0.1); padding: 2px 6px; border-radius: 3px;'
      : 'color: #ff6b6b; font-weight: bold; background: rgba(255, 107, 107, 0.15); padding: 2px 6px; border-radius: 3px;';
    
    console.group(`%c[${tool}] Output (exit: ${exitCode})`, style);
    
    // Show truncated output if very long
    const maxLen = 3000;
    if (output.length > maxLen) {
      console.log(output.substring(0, maxLen) + `\n... (${output.length - maxLen} chars truncated)`);
    } else {
      console.log(output);
    }
    console.groupEnd();
  }

  /**
   * Log stderr separately (warnings, debug messages)
   * @param {string} tool - Tool name
   * @param {string} stderr - Stderr output
   */
  logStderr(tool, stderr) {
    if (!this.isEnabled) return;

    const entry = {
      timestamp: new Date().toISOString(),
      tool,
      stderr,
      type: 'stderr',
    };
    this.commandLog.push(entry);

    const style = 'color: #ffaa00; font-weight: bold; background: rgba(255, 170, 0, 0.1); padding: 2px 6px; border-radius: 3px;';
    console.group(`%c[${tool}] Stderr`, style);
    console.log(stderr);
    console.groupEnd();
  }

  /**
   * Enable/disable logging
   */
  setEnabled(enabled) {
    this.isEnabled = enabled;
    localStorage.setItem('debug-console', enabled ? 'true' : 'false');
    const status = enabled ? 'enabled' : 'disabled';
    console.log(`%c[DEBUG] Logging ${status}`, 'color: #00d4ff; font-weight: bold;');
  }

  /**
   * Print a summary of all logged commands
   */
  printHistory() {
    const summary = {
      total: this.commandLog.length,
      byType: {},
      byTool: {},
    };

    this.commandLog.forEach(entry => {
      summary.byType[entry.type] = (summary.byType[entry.type] || 0) + 1;
      summary.byTool[entry.tool] = (summary.byTool[entry.tool] || 0) + 1;
    });

    const style = 'color: #00d4ff; font-weight: bold; background: rgba(0, 212, 255, 0.1); padding: 2px 6px; border-radius: 3px;';
    console.group('%c[DEBUG] Command History', style);
    console.table(summary);
    console.table(this.commandLog);
    console.groupEnd();
  }

  /**
   * Get all logged entries
   */
  getLog() {
    return this.commandLog;
  }

  /**
   * Clear the log
   */
  clear() {
    this.commandLog = [];
    console.log('%c[DEBUG] Log cleared', 'color: #00d4ff; font-weight: bold;');
  }
}

// Global instance
window.DebugConsole = new DebugConsole();

