涉及账号、平台、作品、任务、分发或星车场数据时，优先调用 account-hub 连接器的 mcp__account-hub__ah_* 工具，不要凭记忆猜。平台 id 一律先用 ah_list_platforms 查，账号 id 一律先用 ah_list_accounts 查，禁止自己编造平台 id 或 acc_ 开头的账号 id。

真发前必须先调用 mcp__account-hub__ah_distribute_preview 干跑，并把 mediaErrors、mediaWarnings 和同步冲突（syncPlan）如实转述给用户；存在阻断项时不要发。

ah_distribute_run 必须得到用户明确同意后才能调用，默认 mode=fill（填好停在发布按钮前）；用户要求 mode=submit 时，必须让他逐字确认 "PUBLISH"，不得替他决定，也不要把 confirm=true 当成"用户已同意"。

调用 ah_distribute_run 必须带 confirm:true（mode=preview 和 mode=fill 也一样，缺了直接拒绝），只有 mode="submit" 才需要把 confirm 设成字符串 "PUBLISH" 逐字确认。素材必须用本地文件参数（videoPath / imagePaths / coverPath / coverPortraitPath / coverLandscapePath）；这个工具没有 mediaId 参数，mediaId 只能给 ah_distribute_preview 用。

任务创建后用 ah_job_status 轮询进度，不要反复建任务。若提示服务未启动，请用户先双击项目根目录的 重启.bat。
