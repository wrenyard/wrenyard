import { execBatchFile } from '@wrenyard/execution'

export const evidencePrograms = { ffmpeg: 'ffmpeg', ffprobe: 'ffprobe' }
export type EvidencePrograms = typeof evidencePrograms


export async function checkEvidencePrograms(programs = evidencePrograms): Promise<Record<keyof EvidencePrograms, boolean>> {
  const available = async (executable: string) => {
    try {
      await execBatchFile(executable, ['-version'], { timeout: 3_000 }, 'evidence')
      return true
    } catch { return false }
  }
  const [ffmpeg, ffprobe] = await Promise.all([available(programs.ffmpeg), available(programs.ffprobe)])
  return { ffmpeg, ffprobe }
}
