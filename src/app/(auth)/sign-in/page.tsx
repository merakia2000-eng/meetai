import { SignInView } from "@/modules/auth/ui/views/sign-in-view";

interface Props {
    searchParams: Promise<{ callbackUrl?: string }>;
}

const Page = async ({ searchParams }: Props) => {
    // 受邀者从 /call/<id> 被重定向到这里时会带上 callbackUrl，
    // 登录成功后要把他送回那场会议，而不是首页。
    const { callbackUrl } = await searchParams;

    return <SignInView callbackUrl={callbackUrl ?? "/"} />
}
export default Page;
