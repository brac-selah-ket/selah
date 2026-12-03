'use client';

import { useEffect, useRef, useState, useTransition } from 'react';
import { toast } from 'sonner';
import { HugeiconsIcon } from '@hugeicons/react';
import { Cancel01Icon, Loading03Icon, Megaphone01Icon, Upload01Icon } from '@hugeicons/core-free-icons';
import { Button } from '@/components/ui/button';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card';
import { Field, FieldDescription, FieldError, FieldLabel } from '@/components/ui/field';
import { Input } from '@/components/ui/input';
import { formatKoreaDate, MEETING_NOTICE_MESSAGE } from '@/lib/meetings/summary';
import { MeetingApiError, postMeetingApi, runMeetingPipeline, type MeetingProgress } from './meeting-pipeline';

const AUDIO_EXTENSIONS = ['mp3', 'm4a', 'wav', 'ogg', 'flac', 'webm', 'aac'];
const AUDIO_ACCEPT = ['audio/*', ...AUDIO_EXTENSIONS.map((extension) => `.${extension}`)].join(',');

type RunState =
  | { status: 'idle' }
  | { status: 'running'; progress: MeetingProgress }
  | { status: 'done'; summary: string; messageCount: number }
  | { status: 'failed'; message: string; summary?: string };

function defaultMeetingTitle(): string {
  return `${formatKoreaDate()} 회의`;
}

function isAudioFile(file: File): boolean {
  const extension = file.name.split('.').pop()?.toLowerCase() ?? '';
  return file.type.startsWith('audio/') || AUDIO_EXTENSIONS.includes(extension);
}

function describeProgress(progress: MeetingProgress): string {
  switch (progress.step) {
    case 'decoding':
      return '녹음 파일을 여는 중이에요. 긴 녹음은 1분 넘게 걸릴 수 있어요.';
    case 'uploading':
      return `조각 ${progress.chunk}/${progress.total} 올리는 중`;
    case 'transcribing':
      return `조각 ${progress.chunk}/${progress.total} 받아쓰는 중`;
    case 'summarizing':
      return '요약을 만들어 Discord에 올리는 중';
  }
}

export function MeetingSummaryPanel() {
  const [title, setTitle] = useState(defaultMeetingTitle);
  const [file, setFile] = useState<File | null>(null);
  const [fileError, setFileError] = useState<string | null>(null);
  const [run, setRun] = useState<RunState>({ status: 'idle' });
  const [isSendingNotice, startNotice] = useTransition();
  const abortRef = useRef<AbortController | null>(null);

  const isRunning = run.status === 'running';

  useEffect(() => {
    if (!isRunning) return;
    const warn = (event: BeforeUnloadEvent) => event.preventDefault();
    window.addEventListener('beforeunload', warn);
    return () => window.removeEventListener('beforeunload', warn);
  }, [isRunning]);

  function sendNotice() {
    startNotice(async () => {
      try {
        await postMeetingApi('/api/meetings/notice', {});
        toast.success('회의 시작 안내를 Discord에 올렸어요');
      } catch (error) {
        toast.error(error instanceof Error ? error.message : '안내를 올리지 못했어요');
      }
    });
  }

  function selectFile(selected: File | null) {
    setRun({ status: 'idle' });
    if (selected && !isAudioFile(selected)) {
      setFile(null);
      setFileError('오디오 파일만 올릴 수 있어요 (mp3, m4a, wav, ogg, flac, webm, aac).');
      return;
    }
    setFileError(null);
    setFile(selected);
  }

  async function start() {
    if (!file) return;
    const controller = new AbortController();
    abortRef.current = controller;
    setRun({ status: 'running', progress: { step: 'decoding' } });

    try {
      const result = await runMeetingPipeline({
        file,
        title: title.trim() || defaultMeetingTitle(),
        signal: controller.signal,
        onProgress: (progress) => setRun({ status: 'running', progress }),
      });
      setRun({ status: 'done', summary: result.summary, messageCount: result.messageCount });
      toast.success('요약을 Discord에 올렸어요');
    } catch (error) {
      if (controller.signal.aborted) {
        setRun({ status: 'failed', message: '처리를 취소했어요. 이미 올라간 녹음 조각은 바로 지워요.' });
        return;
      }
      setRun({
        status: 'failed',
        message: error instanceof Error ? error.message : '처리 중 문제가 생겼어요.',
        summary: error instanceof MeetingApiError ? error.summary : undefined,
      });
    } finally {
      abortRef.current = null;
    }
  }

  const summaryToShow = run.status === 'done' || run.status === 'failed' ? run.summary : undefined;

  return (
    <div className="flex flex-col gap-6">
      <Card>
        <CardHeader>
          <CardTitle>회의 시작 안내</CardTitle>
          <CardDescription>녹음을 시작하기 전에 회의 채널에 아래 안내를 올려 주세요.</CardDescription>
        </CardHeader>
        <CardContent>
          <div className="flex flex-col items-start gap-3">
            <p className="rounded-md bg-muted px-3 py-2 text-sm text-muted-foreground">{MEETING_NOTICE_MESSAGE}</p>
            <Button variant="outline" onClick={sendNotice} disabled={isSendingNotice}>
              <HugeiconsIcon icon={Megaphone01Icon} strokeWidth={2} data-icon="inline-start" />
              {isSendingNotice ? '보내는 중...' : '회의 시작 안내 보내기'}
            </Button>
          </div>
        </CardContent>
      </Card>

      <Card>
        <CardHeader>
          <CardTitle>녹음 올리기</CardTitle>
          <CardDescription>
            직접 녹음한 파일이나 Craig 봇의 single-track mix 파일을 올리면 받아쓰고 요약해서 회의 채널에 올려요.
            최대 3시간까지 처리할 수 있어요.
          </CardDescription>
        </CardHeader>
        <CardContent>
          <div className="flex flex-col gap-4">
            <Field>
              <FieldLabel htmlFor="meeting-title">회의 제목</FieldLabel>
              <Input
                id="meeting-title"
                value={title}
                maxLength={100}
                onChange={(event) => setTitle(event.target.value)}
                disabled={isRunning}
              />
            </Field>
            <Field>
              <FieldLabel htmlFor="meeting-audio">녹음 파일</FieldLabel>
              <Input
                id="meeting-audio"
                type="file"
                accept={AUDIO_ACCEPT}
                onChange={(event) => selectFile(event.target.files?.[0] ?? null)}
                disabled={isRunning}
              />
              <FieldDescription>mp3, m4a, wav, ogg, flac, webm, aac. 원본 녹음은 받아쓰기가 끝나면 바로 지워요.</FieldDescription>
              {fileError && <FieldError>{fileError}</FieldError>}
            </Field>

            <div className="flex flex-wrap gap-2">
              <Button onClick={start} disabled={!file || isRunning}>
                <HugeiconsIcon icon={Upload01Icon} strokeWidth={2} data-icon="inline-start" />
                받아쓰기·요약 시작
              </Button>
              {isRunning && run.progress.step !== 'summarizing' && (
                <Button variant="ghost" onClick={() => abortRef.current?.abort()}>
                  <HugeiconsIcon icon={Cancel01Icon} strokeWidth={2} data-icon="inline-start" />
                  취소
                </Button>
              )}
            </div>

            {run.status === 'running' && (
              <p className="flex items-center gap-2 text-sm text-muted-foreground" aria-live="polite">
                <HugeiconsIcon icon={Loading03Icon} strokeWidth={2} className="size-4 animate-spin" />
                {describeProgress(run.progress)}
              </p>
            )}
            {run.status === 'done' && (
              <p className="text-sm text-success" aria-live="polite">
                Discord 회의 채널에 요약 {run.messageCount}개 메시지와 받아쓰기 파일을 올렸어요.
              </p>
            )}
            {run.status === 'failed' && (
              <p className="text-sm text-destructive" role="alert">
                {run.message}
              </p>
            )}
            {summaryToShow && (
              <pre className="max-h-96 overflow-auto whitespace-pre-wrap rounded-md border border-border bg-muted/40 p-3 text-sm">
                {summaryToShow}
              </pre>
            )}
          </div>
        </CardContent>
      </Card>
    </div>
  );
}
