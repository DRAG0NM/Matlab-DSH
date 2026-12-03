function dsh_readfile(fname, tok, blockBytes, pauseSec, maxBytes)
%DSH_READFILE 把文件按块 base64 打印到命令行窗口，供驱动器流式回读。
%
%   fname      : 文件名（绝对路径或相对当前文件夹）
%   tok        : 本次读取的唯一标记
%   blockBytes : 每块原始字节数，默认 256（base64 后约 344 字符，避免命令行窗口
%                单行截断，同时保证窗口里至少能看到两块）
%   pauseSec   : 每块之间的停顿，默认 0.18 秒（驱动器在这段时间里读窗口）
%   maxBytes   : 允许读取的最大字节数，默认 256KB（读写都在 MATLAB 侧完成时保护会话）
%
% 输出协议（每块一行）：
%   [DSH:RD:<tok>:<序号4位>:<原始字节数>]<base64>
%   [DSH:RD:<tok>:total]<总字节数>:<校验和>
%   [DSH:RD:<tok>:end]
%
% 为什么用校验和：命令行窗口只保留一小段滚动内容，驱动器可能漏读某块；
% 用「总字节数 + 字节和」可以在本地验证完整性，不完整就整次重读。
    if nargin < 3 || isempty(blockBytes)
        blockBytes = 256;
    end
    if nargin < 4 || isempty(pauseSec)
        pauseSec = 0.18;
    end
    if nargin < 5 || isempty(maxBytes)
        maxBytes = 262144;
    end

    fid = fopen(fname, 'rb');
    if fid < 0
        fprintf('[DSH:RD:%s:error]cannot open %s\n', tok, fname);
        return
    end
    fseek(fid, 0, 'eof');
    declared = ftell(fid);
    fseek(fid, 0, 'bof');
    if declared > maxBytes
        fclose(fid);
        fprintf('[DSH:RD:%s:error]file too large (%d bytes > %d)\n', tok, declared, maxBytes);
        return
    end
    data = fread(fid, Inf, '*uint8')';
    fclose(fid);

    total = numel(data);
    checksum = mod(sum(double(data)), 2147483647);

    nBlocks = ceil(total / blockBytes);
    for k = 1:nBlocks
        first = (k - 1) * blockBytes + 1;
        last = min(k * blockBytes, total);
        payload = matlab.net.base64encode(data(first:last));
        fprintf('[DSH:RD:%s:%04d:%d]%s\n', tok, k, last - first + 1, payload);
        pause(pauseSec);
    end
    fprintf('[DSH:RD:%s:total]%d:%d\n', tok, total, checksum);
    fprintf('[DSH:RD:%s:end]\n', tok);
end
