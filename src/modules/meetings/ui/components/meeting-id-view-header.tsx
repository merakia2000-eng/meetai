import Link from "next/link";
import { ChevronRightIcon, TrashIcon, PencilIcon, MoreVerticalIcon, LogOutIcon } from "lucide-react";

import { Button } from "@/components/ui/button";
import {
    DropdownMenu,
    DropdownMenuTrigger,
    DropdownMenuItem,
    DropdownMenuContent,
} from "@/components/ui/dropdown-menu";
import {
    Breadcrumb,
    BreadcrumbItem,
    BreadcrumbLink,
    BreadcrumbList,
    BreadcrumbSeparator,
} from "@/components/ui/breadcrumb";

import { InviteMeetingButton } from "./invite-meeting-button";

interface Props {
    meetingId: string;
    meetingName: string;
    /** 仅创建者可见的操作；受邀者不传，菜单里只会出现"退出会议"。 */
    onEdit?: () => void;
    onRemove?: () => void;
    /** 受邀者退出会议：只移除自己的参会记录，不动会议数据。 */
    onLeave?: () => void;
}

export const MeetingIdViewHeader = ({
    meetingId,
    meetingName,
    onEdit,
    onRemove,
    onLeave,
}: Props) => {
    return (
        <div className="flex items-center justify-between gap-x-2">
            <Breadcrumb>
                <BreadcrumbList>
                    <BreadcrumbItem>
                        <BreadcrumbLink asChild className="font-medium text-xl">
                            <Link href="/meetings">
                                My Meeting
                            </Link>
                        </BreadcrumbLink>
                    </BreadcrumbItem>
                    <BreadcrumbSeparator className="text-foreground text-xl font-medium [&>svg]:size-4">
                        <ChevronRightIcon />
                    </BreadcrumbSeparator>
                    <BreadcrumbItem>
                        <BreadcrumbLink asChild className="font-medium text-xl text-foreground">
                            <Link href={`/meetings/${meetingId}`}>
                                {meetingName}
                            </Link>
                        </BreadcrumbLink>
                    </BreadcrumbItem>
                </BreadcrumbList>
            </Breadcrumb>
            <div className="flex items-center gap-x-2">
                <InviteMeetingButton meetingId={meetingId} />
                {/* Without modal={false}, the dialog that this dropdown opens cause the website to get unclickable */}
                <DropdownMenu modal={false}>
                    <DropdownMenuTrigger asChild>
                        <Button variant="ghost">
                            <MoreVerticalIcon />
                        </Button>
                    </DropdownMenuTrigger>
                    <DropdownMenuContent align="end">
                        {onEdit && (
                            <DropdownMenuItem onClick={onEdit}>
                                <PencilIcon className="size-4 text-black" />
                                Edit
                            </DropdownMenuItem>
                        )}
                        {onRemove && (
                            <DropdownMenuItem onClick={onRemove}>
                                <TrashIcon className="size-4 text-black" />
                                Delete
                            </DropdownMenuItem>
                        )}
                        {onLeave && (
                            <DropdownMenuItem onClick={onLeave}>
                                <LogOutIcon className="size-4 text-black" />
                                Leave meeting
                            </DropdownMenuItem>
                        )}
                    </DropdownMenuContent>
                </DropdownMenu>
            </div>
        </div>
    );
};