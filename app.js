const express = require('express');
const http = require('http');
const socketIO = require('socket.io');
const { exec, spawn } = require('child_process');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const app = express();
const server = http.createServer(app);
const io = socketIO(server);

// 不再使用全局变量，而是在每个socket连接中存储runProcess

// 静态文件服务
app.use(express.static(path.join(__dirname, 'public')));

// 主页面
app.get('/', (req, res) => {
  res.sendFile(path.join(__dirname, 'index.html'));
});

// 环境检测
function checkGcc() {
  try {
    exec('gcc --version', (error, stdout, stderr) => {
      if (error) {
        console.warn('警告: 未检测到GCC编译器，编译功能将不可用');
        return false;
      }
      console.log('GCC编译器检测正常');
      return true;
    });
  } catch (error) {
    console.warn('警告: 未检测到GCC编译器，编译功能将不可用');
    return false;
  }
}

// 启动时检测GCC
checkGcc();

// 编译和运行C代码
io.on('connection', (socket) => {
  // 在socket对象中存储runProcess
  socket.runProcess = null;
  
  socket.on('compile', (data) => {
    try {
      const { code, fileName, gccPath } = data;
      
      // 输入校验：只允许字母数字下划线
      if (!fileName || !/^[a-zA-Z0-9_]+$/.test(fileName)) {
        socket.emit('compile_error', { error: '文件名只能包含字母、数字和下划线' });
        return;
      }
      
      const tempDir = path.join(__dirname, 'temp');
      
      // 创建临时目录
      if (!fs.existsSync(tempDir)) {
        fs.mkdirSync(tempDir);
      }
      
      // 生成随机文件名，防止碰撞
      const randomId = crypto.randomBytes(8).toString('hex');
      const safeFileName = `${fileName}_${randomId}`;
      const filePath = path.join(tempDir, `${safeFileName}.c`);
      const exePath = path.join(tempDir, `${safeFileName}.exe`);
      
      // 写入C代码文件
      fs.writeFileSync(filePath, code);
      
      // 编译C代码，加入安全参数
      const gcc = gccPath || 'gcc';
      const gccCmd = `${gcc} -D_GNU_SOURCE -fno-builtin-system ${filePath} -o ${exePath}`;
      
      const compileStartTime = Date.now();
      
      exec(gccCmd, (error, stdout, stderr) => {
        try {
          const compileEndTime = Date.now();
          const compileTime = (compileEndTime - compileStartTime).toFixed(2);
          
          if (error || stderr) {
            socket.emit('compile_error', { error: stderr || stdout, time: compileTime });
            return;
          }
          
          // 运行编译后的程序
          const runStartTime = Date.now();
          socket.runProcess = spawn(exePath, [], { 
            timeout: 5000,
            stdio: ['pipe', 'pipe', 'pipe'] // 开启stdin、stdout、stderr
          });
          
          let runStdout = '';
          let runStderr = '';
          
          socket.runProcess.stdout.on('data', (data) => {
            runStdout += data;
          });
          
          socket.runProcess.stderr.on('data', (data) => {
            runStderr += data;
          });
          
          // 当程序需要输入时，向前端发送need_input事件
          setTimeout(() => {
            if (socket.runProcess && !socket.runProcess.killed) {
              // 检查程序是否仍在运行（可能在等待输入）
              socket.emit('need_input');
            }
          }, 100);
          
          socket.runProcess.on('close', (code, signal) => {
            try {
              const runEndTime = Date.now();
              const runTime = (runEndTime - runStartTime).toFixed(2);
              
              if ((code !== null && code !== 0) || runStderr) {
                socket.emit('run_error', { error: runStderr || `程序退出码: ${code}`, time: runTime });
              } else {
                socket.emit('run_success', { output: runStdout, time: runTime, compileTime: compileTime });
              }
            } catch (err) {
              socket.emit('run_error', { error: '运行时发生错误' });
            } finally {
              // 清理临时文件
              setTimeout(() => {
                try {
                  if (fs.existsSync(filePath)) fs.unlinkSync(filePath);
                  if (fs.existsSync(exePath)) fs.unlinkSync(exePath);
                } catch (err) {
                  // 忽略删除错误
                }
              }, 1000);
            }
          });
          
          socket.runProcess.on('error', (err) => {
            try {
              socket.emit('run_error', { error: `运行失败: ${err.message}` });
            } catch (err) {
              // 忽略错误
            } finally {
              // 清理临时文件
              setTimeout(() => {
                try {
                  if (fs.existsSync(filePath)) fs.unlinkSync(filePath);
                  if (fs.existsSync(exePath)) fs.unlinkSync(exePath);
                } catch (err) {
                  // 忽略删除错误
                }
              }, 1000);
            }
          });
          
          // 超时处理
          socket.runProcess.on('timeout', () => {
            socket.runProcess.kill();
            socket.emit('run_error', { error: '程序运行超时' });
            
            // 清理临时文件
            setTimeout(() => {
              try {
                if (fs.existsSync(filePath)) fs.unlinkSync(filePath);
                if (fs.existsSync(exePath)) fs.unlinkSync(exePath);
              } catch (err) {
                // 忽略删除错误
              }
            }, 1000);
          });
          
        } catch (err) {
          socket.emit('run_error', { error: '运行时发生错误' });
          
          // 清理临时文件
          setTimeout(() => {
            try {
              if (fs.existsSync(filePath)) fs.unlinkSync(filePath);
              if (fs.existsSync(exePath)) fs.unlinkSync(exePath);
            } catch (err) {
              // 忽略删除错误
            }
          }, 1000);
        }
      });
      
    } catch (error) {
      socket.emit('compile_error', { error: '服务器内部错误' });
    }
  });
  
  // 前端错误捕获
  socket.on('connect_error', () => {
    socket.emit('server_error', { error: '无法连接到编译服务器' });
  });
  
  // 处理用户输入
  socket.on('user_input', (data) => {
    if (socket.runProcess && socket.runProcess.stdin) {
      socket.runProcess.stdin.write(data.input);
      // 不要立即关闭stdin，让程序处理完输入
      // socket.runProcess.stdin.end();
    }
  });
});

const PORT = process.env.PORT || 3000;
server.listen(PORT, () => {
  console.log(`Server running on port ${PORT}`);
});
