import { PageHeader } from '@/components/layout/page-header';
import { MeetingSummaryPanel } from '@/components/meetings/meeting-summary-panel';

export default function MeetingsPage() {
  return (
    <div className="mx-auto w-full max-w-3xl">
      <PageHeader
        title="회의 요약"
        description="회의 녹음을 올리면 받아쓰고 요약해서 Discord 회의 채널에 올려요."
      />
      <MeetingSummaryPanel />
    </div>
  );
}
