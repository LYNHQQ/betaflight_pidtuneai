import { NextRequest, NextResponse } from 'next/server';
import { writeFile, unlink } from 'fs/promises';
import { join } from 'path';
import { v4 as uuidv4 } from 'uuid';
import { execFile } from 'child_process';
import { promisify } from 'util';
import os from 'os';

const execFileAsync = promisify(execFile);

type PythonCandidate = {
  command: string;
  preArgs?: string[];
};

type ProcessExecError = {
  code?: string | number;
  message?: string;
  stderr?: unknown;
};

function getPythonCandidates(): PythonCandidate[] {
  const candidates: PythonCandidate[] = [];
  const seen = new Set<string>();

  const addCandidate = (command: string, preArgs: string[] = []) => {
    const key = `${command} ${preArgs.join(' ')}`.trim();
    if (!seen.has(key)) {
      seen.add(key);
      candidates.push({ command, preArgs });
    }
  };

  if (process.env.PYTHON_PATH) {
    addCandidate(process.env.PYTHON_PATH);
  }
  if (process.env.PYTHON) {
    addCandidate(process.env.PYTHON);
  }

  if (process.platform === 'win32') {
    addCandidate('python');
    addCandidate('py', ['-3']);
    addCandidate('py');
  } else {
    addCandidate('python3');
    addCandidate('python');
  }

  return candidates;
}

async function runAnalysis(
  scriptPath: string,
  tempFilePath: string,
  weight: string,
  size: string,
  style: string
) {
  const candidates = getPythonCandidates();
  let lastError: unknown = null;

  for (const candidate of candidates) {
    try {
      const { stdout, stderr } = await execFileAsync(
        candidate.command,
        [...(candidate.preArgs ?? []), scriptPath, tempFilePath, weight, size, style],
        {
          encoding: 'utf8',
          windowsHide: true,
          maxBuffer: 10 * 1024 * 1024,
        }
      );

      return { stdout, stderr };
    } catch (error: unknown) {
      lastError = error;
      const execError = error as ProcessExecError;

      const commandMissing =
        execError.code === 'ENOENT' ||
        execError.code === 9009 ||
        (typeof execError.message === 'string' &&
          execError.message.includes('is not recognized'));

      const pyNoDefault =
        candidate.command === 'py' &&
        typeof execError.stderr === 'string' &&
        execError.stderr.includes("Can't find a default Python");

      if (commandMissing || pyNoDefault) {
        continue;
      }

      throw error;
    }
  }

  const tried = candidates
    .map(({ command, preArgs }) => [command, ...(preArgs ?? [])].join(' '))
    .join(', ');
  const detail =
    lastError instanceof Error ? lastError.message : String(lastError ?? '');
  throw new Error(
    `No usable Python interpreter found. Tried: ${tried}. Last error: ${detail}`
  );
}

export async function POST(req: NextRequest) {
  try {
    const formData = await req.formData();
    const file = formData.get('file') as File;
    const weight = formData.get('weight') as string || '';
    const size = formData.get('size') as string || '';
    const style = formData.get('style') as string || 'freestyle';

    if (!file) {
      return NextResponse.json({ error: 'No file uploaded' }, { status: 400 });
    }

    const buffer = Buffer.from(await file.arrayBuffer());
    const tempFileName = `${uuidv4()}-${file.name}`;
    const tempFilePath = join(os.tmpdir(), tempFileName);

    await writeFile(tempFilePath, buffer);

    const scriptPath = join(process.cwd(), 'scripts', 'analyze_log.py');

    try {
      const { stdout, stderr } = await runAnalysis(
        scriptPath,
        tempFilePath,
        weight,
        size,
        style
      );

      if (stderr?.trim()) {
        console.warn('analyze_log.py stderr:', stderr);
      }

      try {
        const result = JSON.parse(stdout);
        return NextResponse.json(result);
      } catch {
        console.error('JSON Parse Error:', stdout);
        return NextResponse.json(
          { error: 'Failed to parse analysis results', details: stdout },
          { status: 500 }
        );
      }
    } catch (execError: unknown) {
      const parsedError = execError as ProcessExecError;
      const details =
        typeof parsedError.message === 'string'
          ? parsedError.message
          : String(execError);

      console.error('Execution Error:', execError);
      return NextResponse.json(
        {
          error: 'Analysis failed',
          details,
          stderr:
            typeof parsedError.stderr === 'string'
              ? parsedError.stderr
              : undefined,
        },
        { status: 500 }
      );
    } finally {
      try {
        await unlink(tempFilePath);
      } catch {
        // Ignore temp file cleanup errors
      }
    }
  } catch (error: unknown) {
    const details = error instanceof Error ? error.message : String(error);
    return NextResponse.json(
      { error: 'Internal Server Error', details },
      { status: 500 }
    );
  }
}
